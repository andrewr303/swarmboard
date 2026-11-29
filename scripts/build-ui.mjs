#!/usr/bin/env node
// Zero-dependency static asset bundler for the Swarmboard Command Center web UI (HOST-12).
// Compiles src/ui/** TypeScript, CSS, HTML, the favicon and the bundled fonts into one self-contained
// TypeScript module at src/ui/bundle.ts, using only Node >= 22 built-ins.
//
// Comments are stripped from the JS (scripts/strip-js-comments.mjs); the source keeps its documentation.
//
// Budgets: text assets (html + js + css + favicon) stay under 144 KiB gzipped; fonts under 80 KiB raw.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { gzipSync } from 'node:zlib'
import { stripJsComments } from './strip-js-comments.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const UI_DIR = resolve(ROOT, 'src', 'ui')
const OUT_FILE = resolve(UI_DIR, 'bundle.ts')

const MAX_TEXT_GZIP_BYTES = 144 * 1024 // html + js + css + favicon, gzipped
const MAX_FONT_BYTES = 80 * 1024 // bundled woff2 files, raw

// Order matters: every module shares one IIFE scope, and top-level `const` initializers run in this
// order. A listed file that does not exist yet is skipped; a file on disk that is not listed fails the
// build, so a new module cannot be forgotten.
const TS_MODULES = [
  'dom.ts',
  'logos.ts',
  'api.ts',
  'state.ts',
  'router.ts',
  'review/markdown.ts',
  'review/diff.ts',
  'review/diagram.ts',
  'review/guide.ts',
  'review/annotate.ts',
  'review/imagedraw.ts',
  'review/viewer.ts',
  'components/sidebar.ts',
  'components/topbar.ts',
  'components/inbox.ts',
  'components/asks.ts',
  'components/attachments.ts',
  'components/composer.ts',
  'components/forum.ts',
  'components/thread.ts',
  'components/drawer.ts',
  'components/views.ts',
  'app.ts',
]

// Type-only or generated files that never enter the bundle.
const TS_IGNORED = new Set(['types.ts', 'actions.ts', 'bundle.ts'])

// Concatenated in this order into /assets/app.css.
const CSS_MODULES = [
  'styles/00-tokens.css',
  'styles/10-base.css',
  'styles/20-shell.css',
  'styles/30-inbox.css',
  'styles/40-thread.css',
  'styles/50-cards.css',
  'styles/60-views.css',
  'styles/70-overlays.css',
  'styles/75-content.css',
  'styles/76-diagram.css',
  'styles/80-review.css',
  'styles.css',
]

const FONT_DIR = resolve(UI_DIR, 'assets', 'fonts')
const FAVICON_FILE = resolve(UI_DIR, 'assets', 'swarmboard-bolt.svg')
const FALLBACK_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#ededed"/><path d="M35 12L17 36h13l-2 16 19-24H34l1-16z" fill="#171717"/></svg>`

function fail(message) {
  console.error(`[build-ui] ${message}`)
  process.exit(1)
}

function toPosix(p) {
  return p.split(sep).join('/')
}

function walk(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name)
    if (statSync(abs).isDirectory()) out.push(...walk(abs))
    else out.push(abs)
  }
  return out
}

/**
 * Strips local static ES `import` statements and top-level `export` keywords from JS output
 * produced by Node's built-in `stripTypeScriptTypes(..., { mode: 'strip' })`.
 */
function stripModuleSyntax(jsCode) {
  // Remove static `import ... from '...'` (handles multi-line named imports and side-effect imports).
  let cleaned = jsCode.replace(
    /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"][^'"]+['"]\s*;?\s*$/gm,
    '',
  )
  // Remove leading `export ` before declarations (function, async function, const, let, class).
  cleaned = cleaned.replace(
    /^(\s*)export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gm,
    '$1',
  )
  // Collapse whitespace-only lines and trim trailing spaces without altering string/regex literals.
  const lines = cleaned
    .split('\n')
    .map((ln) => ln.replace(/[ \t]+$/g, ''))
    .filter((ln) => ln.trim().length > 0)
  return lines.join('\n')
}

/** Names declared at column 0 of a stripped module: the bundle's shared top-level scope. */
function topLevelNames(js) {
  const names = []
  const re = /^(?:async\s+function\s*\*?|function\s*\*?|const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm
  let match
  while ((match = re.exec(js)) !== null) names.push(match[1])
  return names
}

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    // Whitespace before a colon is kept: `.a :hover` is a descendant selector, not `.a:hover`.
    .replace(/\s*([{};,>~])\s*/g, '$1')
    .replace(/:\s+/g, ':')
    .replace(/;}/g, '}')
    .trim()
}

function minifyHtml(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\n\s+/g, '\n')
    .trim()
}

function sha256Etag(data) {
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 16)
  return `"${hash}"`
}

function assertEveryFileListed() {
  const listedTs = new Set(TS_MODULES)
  const strayTs = walk(UI_DIR)
    .map((abs) => toPosix(relative(UI_DIR, abs)))
    .filter((rel) => rel.endsWith('.ts') && !rel.endsWith('.d.ts') && !TS_IGNORED.has(rel) && !listedTs.has(rel))
  if (strayTs.length > 0) {
    fail(`UI modules exist but are not in TS_MODULES (scripts/build-ui.mjs): ${strayTs.join(', ')}`)
  }
  const listedCss = new Set(CSS_MODULES)
  const strayCss = walk(UI_DIR)
    .map((abs) => toPosix(relative(UI_DIR, abs)))
    .filter((rel) => rel.endsWith('.css') && !listedCss.has(rel))
  if (strayCss.length > 0) {
    fail(`UI stylesheets exist but are not in CSS_MODULES (scripts/build-ui.mjs): ${strayCss.join(', ')}`)
  }
}

function build() {
  assertEveryFileListed()

  const jsParts = []
  const declaredIn = new Map()
  const duplicates = []
  for (const rel of TS_MODULES) {
    const abs = resolve(UI_DIR, rel)
    if (!existsSync(abs)) continue
    const rawTs = readFileSync(abs, 'utf8')
    const stripped = stripTypeScriptTypes(rawTs, { mode: 'strip' })
    let uncommented
    try {
      uncommented = stripJsComments(stripped)
    } catch (err) {
      fail(`${rel}: cannot strip comments: ${err instanceof Error ? err.message : String(err)}`)
    }
    const moduleFree = stripModuleSyntax(uncommented)
    if (/^\s*export\b/m.test(moduleFree)) {
      fail(`${rel}: only \`export\` before function/const/let/class is supported (no default, list or re-exports)`)
    }
    for (const name of topLevelNames(moduleFree)) {
      const first = declaredIn.get(name)
      if (first !== undefined) duplicates.push(`${name} (${first} and ${rel})`)
      else declaredIn.set(name, rel)
    }
    jsParts.push(`// --- ${rel}\n${moduleFree}`)
  }
  if (duplicates.length > 0) {
    fail(
      `Duplicate top-level names across UI modules (they share one scope; later ones would silently win):\n  ${duplicates.join('\n  ')}`,
    )
  }
  if (jsParts.length === 0) fail('no UI modules found')

  const appJs = `(() => {\n'use strict';\n${jsParts.join('\n')}\n})();\n`

  // Syntax-verify emitted JS bundle using V8 parser (compile-only, never executes).
  try {
    new vm.Script(appJs, { filename: 'assets/app.js' })
  } catch (err) {
    console.error('[build-ui] Syntax error in bundled app.js:', err)
    process.exit(1)
  }

  // Static XSS hygiene guard: refuse build if unsafe DOM sinks appear in UI bundle.
  if (/\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b|\bdocument\.write\s*\(/.test(appJs)) {
    fail('Security refusal: unsafe HTML sink detected in UI bundle!')
  }

  const cssSources = CSS_MODULES.map((rel) => resolve(UI_DIR, rel))
    .filter((abs) => existsSync(abs))
    .map((abs) => readFileSync(abs, 'utf8'))
  if (cssSources.length === 0) fail('no UI stylesheets found')
  const appCss = minifyCss(cssSources.join('\n'))
  const indexHtml = minifyHtml(readFileSync(resolve(UI_DIR, 'index.html'), 'utf8'))
  const faviconSvg = existsSync(FAVICON_FILE) ? readFileSync(FAVICON_FILE, 'utf8').trim() : FALLBACK_FAVICON_SVG

  const textAssets = [
    { path: '/', contentType: 'text/html; charset=utf-8', cacheControl: 'no-cache', body: indexHtml },
    {
      path: '/assets/app.js',
      contentType: 'text/javascript; charset=utf-8',
      cacheControl: 'public, max-age=300, must-revalidate',
      body: appJs,
    },
    {
      path: '/assets/app.css',
      contentType: 'text/css; charset=utf-8',
      cacheControl: 'public, max-age=300, must-revalidate',
      body: appCss,
    },
    {
      path: '/assets/favicon.svg',
      contentType: 'image/svg+xml; charset=utf-8',
      cacheControl: 'public, max-age=86400',
      body: faviconSvg,
    },
  ]

  let totalRawBytes = 0
  let totalGzipBytes = 0
  const assetRecords = {}
  const report = []

  for (const a of textAssets) {
    const rawBuf = Buffer.from(a.body, 'utf8')
    const gzBuf = gzipSync(rawBuf, { level: 9 })
    totalRawBytes += rawBuf.byteLength
    totalGzipBytes += gzBuf.byteLength
    assetRecords[a.path] = {
      contentType: a.contentType,
      cacheControl: a.cacheControl,
      etag: sha256Etag(rawBuf),
      rawBytes: rawBuf.byteLength,
      gzipBytes: gzBuf.byteLength,
      body: a.body,
    }
    report.push([a.path, rawBuf.byteLength, gzBuf.byteLength])
  }

  if (totalGzipBytes >= MAX_TEXT_GZIP_BYTES) {
    fail(`Text assets exceed the ${MAX_TEXT_GZIP_BYTES / 1024} KiB gzipped budget: ${totalGzipBytes} bytes >= ${MAX_TEXT_GZIP_BYTES} bytes`)
  }

  // Fonts are binary (woff2 is already compressed): base64 in the bundle, decoded once by the server.
  let fontBytes = 0
  const fontFiles = existsSync(FONT_DIR)
    ? readdirSync(FONT_DIR).filter((name) => name.endsWith('.woff2')).sort()
    : []
  for (const name of fontFiles) {
    const buf = readFileSync(join(FONT_DIR, name))
    fontBytes += buf.byteLength
    const path = `/assets/fonts/${name}`
    assetRecords[path] = {
      contentType: 'font/woff2',
      cacheControl: 'public, max-age=31536000, immutable',
      etag: sha256Etag(buf),
      rawBytes: buf.byteLength,
      gzipBytes: buf.byteLength,
      encoding: 'base64',
      body: buf.toString('base64'),
    }
    report.push([path, buf.byteLength, buf.byteLength])
  }
  if (fontBytes >= MAX_FONT_BYTES) {
    fail(`Fonts exceed the 80 KiB budget: ${fontBytes} bytes >= ${MAX_FONT_BYTES} bytes`)
  }

  const assetCount = Object.keys(assetRecords).length
  const lines = [
    '// AUTO-GENERATED by scripts/build-ui.mjs — do not edit manually.',
    '// Self-contained static asset bundle for Swarmboard Command Center Web UI (HOST-12).',
    '',
    'export interface UiBundledAsset {',
    '  readonly contentType: string',
    '  readonly cacheControl: string',
    '  readonly etag: string',
    '  readonly rawBytes: number',
    '  readonly gzipBytes: number',
    "  /** Absent for text; 'base64' for binary assets such as fonts. */",
    "  readonly encoding?: 'base64'",
    '  readonly body: string',
    '}',
    '',
    'export interface UiBundleStats {',
    '  /** Text assets only (html, js, css, favicon). */',
    '  readonly totalRawBytes: number',
    '  /** Text assets only, gzipped: the figure the budget applies to. */',
    '  readonly totalGzipBytes: number',
    '  readonly assetCount: number',
    '  readonly fontBytes: number',
    '  readonly maxTextGzipBytes: number',
    '  readonly maxFontBytes: number',
    '}',
    '',
    `export const UI_BUNDLE_STATS: UiBundleStats = Object.freeze(${JSON.stringify({
      totalRawBytes,
      totalGzipBytes,
      assetCount,
      fontBytes,
      maxTextGzipBytes: MAX_TEXT_GZIP_BYTES,
      maxFontBytes: MAX_FONT_BYTES,
    })})`,
    '',
    `export const UI_ASSETS: Readonly<Record<string, UiBundledAsset>> = Object.freeze(${JSON.stringify(assetRecords, null, 2)})`,
    '',
  ]

  writeFileSync(OUT_FILE, lines.join('\n'), 'utf8')

  const kbRaw = (totalRawBytes / 1024).toFixed(1)
  const kbGz = (totalGzipBytes / 1024).toFixed(2)
  console.log(
    `[build-ui] Wrote src/ui/bundle.ts (${assetCount} assets; text ${kbRaw} KiB raw, ${kbGz} KiB gzipped < ${MAX_TEXT_GZIP_BYTES / 1024} KiB budget; fonts ${(fontBytes / 1024).toFixed(1)} KiB < 80 KiB budget)`,
  )
  for (const [path, raw, gz] of report) {
    console.log(
      `  ${path.padEnd(46)} ${(raw / 1024).toFixed(1).padStart(6)} KiB raw | ${(gz / 1024).toFixed(2).padStart(6)} KiB gz | ETag ${assetRecords[path].etag}`,
    )
  }
}

build()
