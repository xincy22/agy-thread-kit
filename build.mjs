/**
 * 构建脚本：
 * 1. 将守护进程 (`scripts/daemon.mjs`)、生命周期 Hook (`scripts/hook.mjs`) 与前端注入 UI (`scripts/ui-bundle.js`)
 *    打包为零外部运行时依赖产物；
 * 2. `--stage <dir>`：导出仅包含插件运行时文件的干净目录（供 `agy plugin validate --strict` 与本地安装）；
 * 3. `--preview <file>`：把实时打包出的 `ui-bundle.js` 注入 `preview-template.html`，生成零依赖单文件交互演示页。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

async function buildBundles() {
  fs.mkdirSync(path.join(rootDir, 'scripts'), { recursive: true })

  // 1. Cross-platform Sidecar Daemon (ESM for Node 20+)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'daemon', 'main.ts')],
    outfile: path.join(rootDir, 'scripts', 'daemon.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    minify: false,
  })

  // 2. Lifecycle Hook (ESM for Node 20+)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'hook', 'main.ts')],
    outfile: path.join(rootDir, 'scripts', 'hook.mjs'),
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    minify: false,
  })

  // 3. Renderer UI Bundle (Browser IIFE, inlines styles.css)
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'ui', 'entry.ts')],
    outfile: path.join(rootDir, 'scripts', 'ui-bundle.js'),
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'iife',
    minify: false,
    loader: {
      '.css': 'text',
    },
  })
}

const RUNTIME_ENTRIES = [
  'plugin.json',
  'hooks.json',
  'README.md',
  'LICENSE',
  'assets',
  'sidecars',
  'scripts',
]

function stageCleanPlugin(targetDir) {
  const resolved = path.resolve(rootDir, targetDir)
  fs.rmSync(resolved, { recursive: true, force: true })
  fs.mkdirSync(resolved, { recursive: true })
  for (const entry of RUNTIME_ENTRIES) {
    const src = path.join(rootDir, entry)
    const dst = path.join(resolved, entry)
    if (!fs.existsSync(src)) continue
    fs.cpSync(src, dst, { recursive: true })
  }
  return resolved
}

function buildPreviewHtml(targetFile) {
  const templatePath = path.join(rootDir, 'preview-template.html')
  const uiBundlePath = path.join(rootDir, 'scripts', 'ui-bundle.js')
  const template = fs.readFileSync(templatePath, 'utf8')
  const uiBundle = fs.readFileSync(uiBundlePath, 'utf8').replace(/<\/script/gi, '<\\/script')
  // 使用函数式替换，避免 bundle 中的 $& / $' / $` 被 String.prototype.replace 误展开损坏代码
  const html = template.replace('<!-- __ATK_UI_BUNDLE__ -->', () => `<script>\n${uiBundle}\n</script>`)
  const resolved = path.resolve(rootDir, targetFile)
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  fs.writeFileSync(resolved, html, 'utf8')
  return resolved
}

async function main() {
  await buildBundles()

  const stageIdx = process.argv.indexOf('--stage')
  if (stageIdx !== -1 && process.argv[stageIdx + 1]) {
    const staged = stageCleanPlugin(process.argv[stageIdx + 1])
    console.log(`[build] staged clean plugin -> ${staged}`)
  } else {
    console.log('[build] built scripts/daemon.mjs, scripts/hook.mjs, scripts/ui-bundle.js')
  }

  const previewIdx = process.argv.indexOf('--preview')
  if (previewIdx !== -1 && process.argv[previewIdx + 1]) {
    const previewPath = buildPreviewHtml(process.argv[previewIdx + 1])
    console.log(`[build] generated interactive preview -> ${previewPath}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
