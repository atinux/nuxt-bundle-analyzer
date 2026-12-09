#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { resolveModulePath } from 'exsolve'
import { join, resolve } from 'pathe'

import { readRunData, renderComment } from './comment'
import { findPullRequest, postComment } from './github'
import { COMPRESSIONS, DEFAULT_METRIC_GROUPS, METRIC_GROUPS, parseLabels, parsePrefix, renderMetrics, REPORTERS } from './metrics'
import bundleAnalyzer from './module'
import { defaultRunsDir, toSlug } from './runs'
import { serve } from './serve'
import { readCommit, upload } from './upload'

const HELP = `Usage: nuxt-bundle-analyzer [command] [rootDir] [options]

Commands:
  analyze   Build the app with analysis and open the analyzer (default)
  serve     Open the analyzer on the runs already written
  upload    Send runs to a hosted viewer from GitHub Actions
  comment   Write a pull request comment comparing two runs, in Markdown
  metrics   Write the sizes of a run for other tools, such as GitLab's merge request metrics

Options for analyze and metrics:
  --name <name>        Name of the run, to keep several and compare them (default: default)

Options for analyze:
  --no-serve           Write the reports without opening the analyzer
  --urls <urls>        Render these URLs, such as /,/blog/hello-world, and record what each
                       one's HTML preloads (comma-separated, repeatable)
  --extends <layer>    Extend the app with a layer, as with nuxi (repeatable)
  --log-level <level>  silent, info or verbose

Options for analyze and serve:
  --port <port>          Port of the analyzer (default: PORT or 3000)
  --allowed-host <host>  Also answer this host, such as a tunnel; a leading dot allows subdomains (repeatable)

Options for upload, comment and metrics:
  --runs <dir>      Directory with one directory per run (default: node_modules/.cache/nuxt-bundle-analyzer)

Options for upload and comment:
  --base <name>     Run to compare against (default: base)
  --head <name>     Run with the change (default: pr)
  --pr <number>     Pull request the comparison is for (default: the one of the GitHub Actions
                    event, also from a workflow_run workflow, found with GITHUB_TOKEN)
  --sha <sha>       Commit the head run, or with --branch the run, was built from

Options for upload:
  --url <url>       Hosted viewer (default: NUXT_BUNDLE_ANALYZER_URL)
  --branch <name>   Instead of a pull request, add the run --name to this branch's history,
                    as built from --sha (default: GITHUB_SHA)

Options for comment:
  --link <url>      Comparison on the hosted viewer, the url upload prints, to lead the comment
  --post            Post the comment on the pull request with GITHUB_TOKEN, or update the one
                    posted before

Options for comment and metrics:
  --output <file>   Write the comment or metrics to this file instead of printing them

Options for metrics:
  --reporter <name>      prometheus or github-action-benchmark (default: prometheus)
  --metrics <groups>     ${METRIC_GROUPS.join(', ')}, comma-separated
                         (default: ${DEFAULT_METRIC_GROUPS.join(',')})
  --compression <names>  ${COMPRESSIONS.join(', ')}, comma-separated (default: all)
  --label <key=value>    Add this label to every sample, such as app=shop to tell apart the apps
                         of a monorepo; github-action-benchmark puts its value before each name
                         (repeatable)
  --prefix <prefix>      Put this before every metric's name, such as shop for
                         shop_nuxt_bundle_bytes; github-action-benchmark puts it before each name
`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'name': { type: 'string', default: 'default' },
    'serve': { type: 'boolean', default: true },
    'no-serve': { type: 'boolean' },
    'urls': { type: 'string', multiple: true, default: [] },
    // Replaced by --urls, and only kept to say so.
    'prerender': { type: 'boolean' },
    'extends': { type: 'string', multiple: true, default: [] },
    'log-level': { type: 'string' },
    'logLevel': { type: 'string' },
    'port': { type: 'string' },
    'allowed-host': { type: 'string', multiple: true, default: [] },
    'runs': { type: 'string' },
    'base': { type: 'string', default: 'base' },
    'head': { type: 'string', default: 'pr' },
    'pr': { type: 'string' },
    'url': { type: 'string' },
    'sha': { type: 'string' },
    'branch': { type: 'string' },
    'link': { type: 'string' },
    'output': { type: 'string' },
    'post': { type: 'boolean', default: false },
    'reporter': { type: 'string', default: 'prometheus' },
    'metrics': { type: 'string' },
    'compression': { type: 'string' },
    'label': { type: 'string', multiple: true, default: [] },
    'prefix': { type: 'string' },
    'help': { type: 'boolean', short: 'h' },
  },
})

const COMMANDS = [
  'analyze',
  'serve',
  'upload',
  'comment',
  'metrics',
]
const command = COMMANDS.includes(positionals[0] ?? '')
  ? positionals.shift()!
  : 'analyze'
const rootDir = resolve(positionals[0] ?? '.')
// An option typed with an en or em dash, such as `—urls`, arrives as the project directory.
if (!existsSync(rootDir)) {
  console.error(`There is no directory ${positionals[0]}. Options start with two hyphens, such as --urls.`)
  process.exit(1)
}
if (values.prerender) {
  console.error('--prerender was replaced by --urls, which renders only the URLs it lists, such as --urls=/,/blog/hello-world.')
  process.exit(1)
}
const urls = [
  ...new Set(values.urls.flatMap(list => list.split(',')).map(url => url.trim()).filter(Boolean)),
]
const relativeUrl = urls.find(url => !url.startsWith('/'))
if (relativeUrl) {
  console.error(`--urls takes paths that start with a slash, such as /${relativeUrl}.`)
  process.exit(1)
}
const runsDir = values.runs
  ? resolve(values.runs)
  : defaultRunsDir(rootDir)
const uiDir = fileURLToPath(new URL('./ui/', import.meta.url))

/** The values of an option, each of which must be one of `allowed`. */
function oneOf<T extends string>(option: string, list: string[], allowed: readonly T[]): T[] {
  const values = list.map(value => value.trim()).filter(Boolean)
  const unknown = values.find(value => !allowed.includes(value as T))
  if (unknown !== undefined || values.length === 0) {
    throw new Error(`${option} takes ${allowed.join(', ')}${unknown === undefined
      ? ''
      : `, not ${unknown}`}.`)
  }
  return values as T[]
}

/** The `@nuxt/kit` of the project's Nuxt, so the build uses the versions the project does. */
async function loadKit(): Promise<typeof import('@nuxt/kit')> {
  const nuxtDir = resolveModulePath('nuxt/package.json', {
    from: join(rootDir, '/'),
    try: true,
  })
  const kit = resolveModulePath('@nuxt/kit', {
    from: [
      join(rootDir, '/'),
      ...nuxtDir
        ? [nuxtDir]
        : [],
    ],
    try: true,
  })
  return kit
    ? import(pathToFileURL(kit).href)
    : import('@nuxt/kit')
}

async function analyze() {
  process.env.NODE_ENV = 'production'
  const kit = await loadKit()
  const nuxt = await kit.loadNuxt({
    cwd: rootDir,
    ready: false,
    overrides: {
      ...(values.extends.length > 0 && { extends: values.extends }),
      ...((values['log-level'] ?? values.logLevel) && { logLevel: (values['log-level'] ?? values.logLevel) as 'info' }),
      // Sonda replaces the reports `build.analyze` adds, and DevTools adds `vite-plugin-inspect` with it.
      build: { analyze: false },
      modules: [bundleAnalyzer],
      bundleAnalyzer: { enabled: true, name: values.name },
      // Only the URLs to measure are rendered: not the app's own prerender routes, the links they crawl, or the routes a module adds.
      nitro: {
        prerender: {
          routes: urls,
          crawlLinks: false,
          ignore: [
            (path: string) => !urls.includes(path),
          ],
        },
      },
    } as Parameters<typeof kit.loadNuxt>[0]['overrides'],
  })
  nuxt.hook('nitro:init', (nitro) => {
    nitro.hooks.hook('prerender:routes', (routes: Set<string>) => {
      for (const route of routes) {
        if (!urls.includes(route)) {
          routes.delete(route)
        }
      }
    })
  })
  await nuxt.ready()
  await kit.buildNuxt(nuxt)
  await nuxt.close()
}

async function open() {
  const url = await serve({
    runsDir,
    uiDir,
    port: Number(values.port ?? process.env.PORT ?? 3000),
    hostname: process.env.HOST || 'localhost',
    allowedHosts: values['allowed-host'],
    current: command === 'analyze'
      ? toSlug(values.name)
      : undefined,
  })
  console.log(`\n  Bundle analyzer: ${url}\n`)
}

async function main() {
  let pull: { number: number, sha: string } | undefined
  if (values.help) {
    console.log(HELP)
    return
  }
  if ((command === 'upload' && !values.branch) || (command === 'comment' && values.post)) {
    pull = values.pr
      ? {
          number: Number(values.pr),
          sha: values.sha ?? '',
        }
      : await findPullRequest()
    // Runs of a commit that is no longer the head of an open pull request are stale.
    if (!pull && process.env.GITHUB_EVENT_PATH) {
      console.log('Skipping: no open pull request has the commit of these runs as its head.')
      return
    }
  }
  if (command === 'upload') {
    const url = values.url ?? process.env.NUXT_BUNDLE_ANALYZER_URL
    let link: string
    if (url && values.branch) {
      const sha = values.sha ?? process.env.GITHUB_SHA
      if (!sha) {
        throw new Error('upload --branch needs --sha <sha> (or GITHUB_SHA) of the commit the run was built from.')
      }
      // The history is in the order of the commits, so a commit git does not have falls back to when it was built.
      const commit = readCommit(rootDir, sha)
      if (!commit.time) {
        console.warn(`git has no commit ${sha} in ${rootDir}, so the history places it when it was built.`)
      }
      link = await upload({
        runsDir,
        url,
        branch: values.branch,
        name: toSlug(values.name),
        ...commit,
      })
    }
    else if (url && pull && Number.isSafeInteger(pull.number) && pull.number > 0) {
      link = await upload({
        runsDir,
        url,
        base: values.base,
        head: values.head,
        pull: pull.number,
        sha: values.sha ?? pull.sha,
      })
    }
    else {
      throw new Error('upload needs --url (or NUXT_BUNDLE_ANALYZER_URL), and --pr <number> or --branch <name>.')
    }
    console.log(link)
    // In GitHub Actions, later steps read the link as `steps.<id>.outputs.url`.
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `url=${link}\n`)
    }
    return
  }
  if (command === 'comment') {
    const [base, head] = await Promise.all([
      readRunData(join(runsDir, toSlug(values.base))),
      readRunData(join(runsDir, toSlug(values.head))),
    ])
    const markdown = renderComment(base, head, { link: values.link, sha: values.sha ?? pull?.sha })
    if (values.output) {
      writeFileSync(values.output, markdown)
    }
    if (values.post) {
      if (!pull || !Number.isSafeInteger(pull.number) || pull.number <= 0) {
        throw new Error('comment --post needs --pr <number>, or to run in GitHub Actions for a pull request.')
      }
      console.log(await postComment(pull.number, markdown))
    }
    else if (!values.output) {
      process.stdout.write(markdown)
    }
    // The run's summary keeps the report too, also when commenting is not allowed.
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown)
    }
    return
  }
  if (command === 'metrics') {
    const options = {
      reporter: oneOf('--reporter', [values.reporter], REPORTERS)[0],
      groups: values.metrics === undefined
        ? undefined
        : oneOf('--metrics', values.metrics.split(','), METRIC_GROUPS),
      compressions: values.compression === undefined
        ? undefined
        : oneOf('--compression', values.compression.split(','), COMPRESSIONS),
      labels: parseLabels(values.label),
      prefix: values.prefix === undefined
        ? undefined
        : parsePrefix(values.prefix),
    }
    const metrics = renderMetrics(await readRunData(join(runsDir, toSlug(values.name))), options)
    if (values.output) {
      writeFileSync(values.output, metrics)
    }
    else {
      process.stdout.write(metrics)
    }
    return
  }
  if (command === 'analyze') {
    await analyze()
  }
  if (command === 'serve' || (values.serve && !values['no-serve'] && !process.env.CI)) {
    await open()
  }
}

main().catch((error) => {
  console.error(error instanceof Error
    ? error.message
    : error)
  process.exit(1)
})
