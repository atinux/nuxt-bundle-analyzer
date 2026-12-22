import type { Nuxt } from '@nuxt/schema'

import { promises as fsp, statSync } from 'node:fs'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import process from 'node:process'
import { defineNuxtModule, useLogger } from '@nuxt/kit'
import { join, relative, resolve } from 'pathe'
import { SondaRollupPlugin, SondaVitePlugin, SondaWebpackPlugin } from 'sonda'

import { collectAnalyzeData } from './collect'
import { defaultRunsDir, RUN_FILES, toSlug } from './runs'

export interface ModuleOptions {
  /**
   * Measure the build. Defaults to on when `build.analyze` is, as `nuxi analyze` turns it on,
   * so a regular `nuxt build` is left alone.
   */
  enabled?: boolean
  /** Name of the run, to keep several and compare them. */
  name: string
  /** Where runs are kept. Defaults to `node_modules/.cache/nuxt-bundle-analyzer`. */
  runsDir?: string
}

/** What each run records about itself in `meta.json`. */
export interface RunMeta {
  name: string
  slug: string
  startTime: number
  endTime: number
}

const logger = useLogger('nuxt-bundle-analyzer')

// Fixed values for what changes on every build, as long as the values they replace so sizes stay the same.
export const BUILD_ID = 'nuxtbndl-anlz-0000-0000-000000000000'
export const SOURCE_DATE_EPOCH = Date.UTC(2016, 9, 26) / 1000
const BUILD_TIMESTAMP = SOURCE_DATE_EPOCH * 1000
const PUBLIC_ASSET_MTIME = new Date(BUILD_TIMESTAMP).toJSON()

const PUBLIC_ASSETS_ID = '#nitro-internal-virtual/public-assets-data'

/** Nitro lists the public files with their mtime, in the order it reads them. */
export function stablePublicAssets(code: string): string {
  const assets = JSON.parse(code.slice(code.indexOf('{'), code.lastIndexOf('}') + 1)) as Record<string, { mtime?: string }>
  const sorted = Object.fromEntries(Object.keys(assets).sort().map(key => [
    key,
    { ...assets[key], mtime: assets[key]!.mtime && PUBLIC_ASSET_MTIME },
  ]))
  return `export default ${JSON.stringify(sorted, null, 2)};`
}

export function buildInfoFiles(dirs: { buildDir: string, publicDir: string }, buildAssetsDir: string): string[] {
  return [
    join(dirs.buildDir, 'manifest'),
    join(dirs.publicDir, buildAssetsDir, 'builds'),
  ]
    .flatMap(dir => [
      join(dir, 'latest.json'),
      join(dir, 'meta', `${BUILD_ID}.json`),
    ])
}

async function fixBuildTimestamp(file: string) {
  const text = await fsp.readFile(file, 'utf8').catch(() => undefined)
  const info = text && JSON.parse(text) as { timestamp?: unknown }
  if (info && typeof info.timestamp === 'number') {
    await fsp.writeFile(file, JSON.stringify({ ...info, timestamp: BUILD_TIMESTAMP }))
  }
}

function isAnalyzing(nuxt: Nuxt) {
  const analyze = nuxt.options.build.analyze
  return analyze === true || (typeof analyze === 'object' && analyze.enabled === true)
}

/**
 * Resolves a source map's source as Sonda does, but drops one that names a directory, which Sonda
 * would try to read. Nuxt's `experimental.extractAsyncDataHandlers` can emit such a source for its
 * `async-data-chunk-*.js` chunks; Sonda counts the bytes of a dropped source as unassigned.
 */
export function resolveSource(path: string, sourceRoot: string): string {
  const source = isAbsolute(path)
    ? path
    : resolvePath(sourceRoot, path)
  return (statSync(source, { throwIfNoEntry: false })?.isDirectory()
    ? null
    : source) as string
}

/**
 * Where Nuxt's client source map sources are relative to. Nuxt rewrites them relative to the
 * directory the maps are served from, `_nuxt` in Nitro's public directory, while Sonda reads the maps
 * from the build directory, `.nuxt/dist/client/_nuxt`, and would resolve every `../` from there. A
 * layer above `rootDir` would then be named inside the build directory.
 */
export function clientSourceRoot(sourceRoot: string, dirs: { buildDir: string, publicDir: string }): string {
  const fromClientDir = relative(join(dirs.buildDir, 'dist/client'), sourceRoot)
  return fromClientDir.startsWith('..')
    ? sourceRoot
    : join(dirs.publicDir, fromClientDir)
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'nuxt-bundle-analyzer',
    configKey: 'bundleAnalyzer',
  },
  defaults: {
    name: process.env.NUXT_BUNDLE_ANALYZER_NAME || 'default',
  },
  setup(options, nuxt) {
    if (nuxt.options.dev || nuxt.options._prepare || !(options.enabled ?? isAnalyzing(nuxt))) {
      return
    }
    // The command adds the module too, so a project that lists it is measured once.
    const state = nuxt as Nuxt & { _bundleAnalyzer?: true }
    if (state._bundleAnalyzer) {
      return
    }
    state._bundleAnalyzer = true

    const startTime = Date.now()
    const slug = toSlug(options.name)
    const runDir = join(resolve(nuxt.options.rootDir, options.runsDir ?? defaultRunsDir(nuxt.options.rootDir)), slug)

    // Nuxt copies the build ID into the runtime config before modules run.
    nuxt.options.buildId = BUILD_ID
    nuxt.options.runtimeConfig.app.buildId = BUILD_ID
    ;(nuxt as Nuxt & { _buildTimestamp?: number })._buildTimestamp = BUILD_TIMESTAMP
    // Replaces the project's own, which usually changes with every commit.
    process.env.SOURCE_DATE_EPOCH = String(SOURCE_DATE_EPOCH)

    // Sonda measures the final, minified output through its source maps. Hidden source maps
    // leave no `sourceMappingURL` comment in the built files.
    nuxt.options.sourcemap = { ...nuxt.options.sourcemap, client: 'hidden', server: true }
    // Nitro empties the source maps of files made only of dependencies, which Sonda needs to break them down.
    // Nuxt's schema leaves Nitro's options open unless `@nuxt/nitro-server` augments it.
    nuxt.options.nitro.experimental = { ...nuxt.options.nitro.experimental, sourcemapMinify: false } as typeof nuxt.options.nitro.experimental
    // Reads the `layout` a page sets with `definePageMeta` at build time, so `nuxt.json` knows
    // which layout each route loads.
    nuxt.options.experimental.extraPageMetaExtractionKeys = [
      ...new Set([
        ...nuxt.options.experimental.extraPageMetaExtractionKeys ?? [],
        'layout',
      ]),
    ]
    // Chunks named after what they hold, such as `_nuxt/stats.js`, read better than hashes.
    const build = (nuxt.options.vite.build ??= {})
    const rollupOptions = (build.rollupOptions ??= {})
    if (!Array.isArray(rollupOptions.output)) {
      rollupOptions.output = { ...rollupOptions.output, chunkFileNames: '_nuxt/[name].js', entryFileNames: '_nuxt/[name].js' }
    }

    const sondaOptions = (filename: string, sourcesPathNormalizer = resolveSource) => ({
      outputDir: runDir,
      filename,
      format: ['json' as const],
      open: false as const,
      gzip: true,
      brotli: true,
      sourcesPathNormalizer,
    })

    let publicDir = join(nuxt.options.rootDir, '.output/public')
    nuxt.hook('nitro:init', (nitro) => {
      publicDir = nitro.options.output.publicDir
    })

    nuxt.hook('vite:extendConfig', (config, { isClient }) => {
      if (!isClient) {
        return
      }
      // With Nuxt 5, the client and server environments share this list of plugins, so it is
      // extended in place and the plugin limits itself to the client environment.
      const plugin = SondaVitePlugin(sondaOptions('client', (path, sourceRoot) =>
        resolveSource(path, clientSourceRoot(sourceRoot, { buildDir: nuxt.options.buildDir, publicDir }))))
      config.plugins?.push({
        ...plugin,
        applyToEnvironment: (environment: { name: string }) => environment.name === 'client',
      } as typeof plugin)
    })
    for (const builder of ['webpack', 'rspack'] as const) {
      nuxt.hook(`${builder}:config`, (configs: { name?: string, plugins?: unknown[] }[]) => {
        configs.find(config => config.name === 'client')?.plugins?.push(new SondaWebpackPlugin(sondaOptions('client')))
      })
    }

    const collect = collectAnalyzeData(nuxt)

    nuxt.hook('build:before', async () => {
      await fsp.rm(runDir, { recursive: true, force: true })
    })

    nuxt.hook('nitro:init', (nitro) => {
      nitro.hooks.hook('rollup:before', async (_nitro: unknown, config: { plugins?: unknown }) => {
        const plugins = ([await config.plugins] as unknown[]).flat(Infinity).filter(Boolean)
        // `deep` follows the source maps of the Vue server build that Nitro bundles, so its components are listed too.
        const plugin = SondaRollupPlugin({
          ...sondaOptions('nitro'),
          deep: true,
        })
        // Sonda writes its report in `closeBundle`, which Nitro v2 never triggers as it does not
        // close its Rollup build, so the report is written right after the bundle instead.
        const report = {
          ...plugin,
          async writeBundle(this: unknown, ...args: unknown[]) {
            await (plugin.writeBundle as ((...args: unknown[]) => Promise<void>) | undefined)?.apply(this, args)
            await (plugin.closeBundle as (() => Promise<void>) | undefined)?.apply(this, [])
          },
          closeBundle: undefined,
        }
        const stable = {
          name: 'nuxt-bundle-analyzer:stable',
          // Runs after Nuxt writes the files in `rollup:before` and before Nitro reads them.
          async buildStart() {
            await Promise.all(buildInfoFiles({ buildDir: nuxt.options.buildDir, publicDir }, nuxt.options.app.buildAssetsDir).map(fixBuildTimestamp))
          },
          transform: (code: string, id: string) => id.endsWith(PUBLIC_ASSETS_ID)
            ? stablePublicAssets(code)
            : undefined,
        }
        config.plugins = [...plugins, stable, report] as typeof config.plugins
      })

      // Nitro has built the server and copied the client build into its public directory.
      nitro.hooks.hook('compiled', async () => {
        await fsp.mkdir(runDir, { recursive: true })
        const data = await collect()
        if (data) {
          await fsp.writeFile(join(runDir, 'nuxt.json'), JSON.stringify(data))
        }
        const meta: RunMeta = {
          name: options.name,
          slug,
          startTime,
          endTime: Date.now(),
        }
        await fsp.writeFile(join(runDir, 'meta.json'), JSON.stringify(meta, null, 2))
        const written = (await fsp.readdir(runDir)).filter(file => RUN_FILES.includes(file))
        logger.success(`Bundle analysis \`${options.name}\` written to \`${relative(process.cwd(), runDir) || '.'}\` (${written.join(', ')}).`)
      })
    })
  },
})
