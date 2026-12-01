import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PLUGIN_DIR_NAME = 'thread-kit'

/**
 * 优先从宿主注入的 `PLUGIN_ROOT` 推导实际插件安装目录名（兼容非 `thread-kit` 目录名或 Marketplace 安装）。
 */
export function resolvePluginDirName(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.PLUGIN_ROOT?.trim()
  if (root) {
    const base = path.basename(path.resolve(root))
    if (base && base !== '.' && base !== '..') {
      return base
    }
  }
  return PLUGIN_DIR_NAME
}

function dedupePaths(items: ReadonlyArray<string | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const isWin = process.platform === 'win32'
  for (const item of items) {
    const trimmed = typeof item === 'string' ? item.trim() : ''
    if (!trimmed) continue
    const resolved = path.resolve(trimmed)
    const key = isWin ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    out.push(resolved)
  }
  return out
}

/** 插件默认共享数据目录（保证 Sidecar 守护进程与 Hook 进程始终定位到同一基路径）。 */
export function canonicalPluginDataDir(
  homeDir: string = os.homedir(),
  pluginDirName: string = PLUGIN_DIR_NAME,
): string {
  return path.join(homeDir, '.gemini', 'config', 'plugin-data', pluginDirName)
}

/** 守护进程使用的持久化数据目录。 */
export function resolveDaemonDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.THREAD_KIT_DATA_DIR?.trim() || env.PLUGIN_DATA?.trim()
  return explicit ? path.resolve(explicit) : canonicalPluginDataDir(homeDir, resolvePluginDirName(env))
}

/** Hook 检索 `pending-hydration` 时的候选目录列表（按优先级去重，兼容 Sidecar 与 Hook 的不同 PLUGIN_DATA 基路径）。 */
export function resolveCandidateDataDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  const dirName = resolvePluginDirName(env)
  const dirNames = dirName === PLUGIN_DIR_NAME ? [dirName] : [dirName, PLUGIN_DIR_NAME]
  const appDirs = resolveCandidateAppDataDirs(env, homeDir)
  const out: Array<string | undefined> = [env.THREAD_KIT_DATA_DIR, env.PLUGIN_DATA]
  for (const name of dirNames) {
    out.push(canonicalPluginDataDir(homeDir, name))
    for (const base of appDirs) {
      out.push(path.join(base, 'plugin_data', name))
      out.push(path.join(base, 'sidecar_data', name, 'daemon', 'data'))
    }
  }
  return dedupePaths(out)
}

/** 解析 Antigravity 应用数据目录（存放 `brain/<conversationId>/.system_generated/logs/transcript.jsonl`）。 */
export function resolveAppDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.ANTIGRAVITY_APP_DATA_DIR?.trim()
  return explicit ? path.resolve(explicit) : path.join(homeDir, '.gemini', 'antigravity')
}

/** 按优先级返回可能存放 `transcript.jsonl` 的产品数据目录列表（Desktop / IDE / CLI）。 */
export function resolveCandidateAppDataDirs(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string[] {
  return dedupePaths([
    env.ANTIGRAVITY_APP_DATA_DIR,
    path.join(homeDir, '.gemini', 'antigravity'),
    path.join(homeDir, '.gemini', 'antigravity-ide'),
    path.join(homeDir, '.gemini', 'antigravity-cli'),
  ])
}

/** 解析全局 `config.json` 路径，用于检测用户是否停用了插件。 */
export function resolveGlobalConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.ANTIGRAVITY_CONFIG_PATH?.trim()
  return explicit ? path.resolve(explicit) : path.join(homeDir, '.gemini', 'config', 'config.json')
}

/** 跨平台解析 Antigravity Electron `DevToolsActivePort` 候选路径（Windows / macOS / Linux）。 */
export function resolveDevToolsPortCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string[] {
  const candidates: Array<string | undefined> = [env.AGY_BROWSER_ACTIVE_PORT_FILE]

  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.join(homeDir, 'AppData', 'Roaming')
    candidates.push(
      path.join(appData, 'Antigravity', 'DevToolsActivePort'),
      path.join(homeDir, 'AppData', 'Roaming', 'Antigravity', 'DevToolsActivePort'),
    )
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
    )
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config')
    candidates.push(
      path.join(xdgConfig, 'Antigravity', 'DevToolsActivePort'),
      path.join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'),
    )
  }

  return dedupePaths(candidates)
}

/** 从 `DevToolsActivePort` 首行解析合法端口号（1..65535）。 */
export function readDevToolsPort(portFilePath: string): number | null {
  try {
    const raw = fs.readFileSync(portFilePath, 'utf8')
    const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? ''
    if (!/^\d{1,5}$/.test(firstLine)) return null
    const port = Number(firstLine)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
  } catch {
    return null
  }
}

/** 依次探测当前可用的 Antigravity 调试端口。 */
export function discoverDevToolsPort(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): { port: number; portFile: string } | null {
  for (const portFile of resolveDevToolsPortCandidates(env, platform, homeDir)) {
    const port = readDevToolsPort(portFile)
    if (port !== null) return { port, portFile }
  }
  return null
}

/** 检查全局 `config.json` 中插件是否处于启用状态（未显式禁用即视为启用）。 */
export function isPluginEnabledInConfig(
  configPath: string,
  pluginDirName: string = resolvePluginDirName(),
): boolean {
  try {
    if (!fs.existsSync(configPath)) return true
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      plugins?: Record<string, { enabled?: unknown }>
    }
    const entry = parsed?.plugins?.[pluginDirName] ?? parsed?.plugins?.[PLUGIN_DIR_NAME]
    if (entry && entry.enabled === false) return false
    return true
  } catch {
    return true
  }
}

/**
 * 同目录临时文件原子写入（`0o600` 权限），Windows 目标被占用时用 `copyFileSync` 覆盖避免先删后写产生空文件窗口。
 */
export function writeFileAtomicSync(filePath: string, content: string): void {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  )
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    try {
      fs.renameSync(tmpPath, resolved)
    } catch {
      // Windows 偶发目标文件被只读句柄占用时，直接覆盖复制而非先 rmSync 留出无文件窗口
      fs.copyFileSync(tmpPath, resolved)
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true })
    } catch {
      // ignore
    }
  }
}

export function writeJsonAtomicSync(filePath: string, data: unknown): void {
  writeFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`)
}
