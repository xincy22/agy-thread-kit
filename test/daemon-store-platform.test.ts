import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isPluginEnabledInConfig,
  readDevToolsPort,
  resolveCandidateDataDirs,
  resolveDevToolsPortCandidates,
  resolvePluginDirName,
} from '../src/daemon/platform.ts'
import { ThreadKitStore } from '../src/daemon/store.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('daemon/platform & store', () => {
  it('resolves DevToolsActivePort candidates across win32, darwin, and linux', () => {
    const win = resolveDevToolsPortCandidates({ APPDATA: 'C:\\Users\\demo\\AppData\\Roaming' }, 'win32', 'C:\\Users\\demo')
    expect(win[0]).toContain('Antigravity')
    expect(win[0]).toContain('DevToolsActivePort')

    const mac = resolveDevToolsPortCandidates({}, 'darwin', '/Users/demo')
    expect(mac).toEqual(['/Users/demo/Library/Application Support/Antigravity/DevToolsActivePort'.replace(/\//g, path.sep)].map((p) => path.resolve(p)))

    const linux = resolveDevToolsPortCandidates({ XDG_CONFIG_HOME: '/home/demo/.xdg' }, 'linux', '/home/demo')
    expect(linux.some((p) => p.includes('.xdg'))).toBe(true)

    const override = resolveDevToolsPortCandidates({ AGY_BROWSER_ACTIVE_PORT_FILE: '/custom/port' }, 'darwin', '/Users/demo')
    expect(override[0]).toBe(path.resolve('/custom/port'))
  })

  it('parses valid DevToolsActivePort files and rejects invalid ones', () => {
    const dir = makeTempDir()
    const valid = path.join(dir, 'valid')
    fs.writeFileSync(valid, '9222\n/devtools/browser/abc\n', 'utf8')
    expect(readDevToolsPort(valid)).toBe(9222)

    const invalid = path.join(dir, 'invalid')
    fs.writeFileSync(invalid, 'not-a-port\n', 'utf8')
    expect(readDevToolsPort(invalid)).toBeNull()
  })

  it('checks plugin enabled status in config.json safely', () => {
    const dir = makeTempDir()
    const cfg = path.join(dir, 'config.json')
    expect(isPluginEnabledInConfig(cfg, 'thread-kit')).toBe(true)

    fs.writeFileSync(cfg, JSON.stringify({ plugins: { 'thread-kit': { enabled: false } } }), 'utf8')
    expect(isPluginEnabledInConfig(cfg, 'thread-kit')).toBe(false)

    fs.writeFileSync(cfg, JSON.stringify({ plugins: { 'thread-kit': { enabled: true } } }), 'utf8')
    expect(isPluginEnabledInConfig(cfg, 'thread-kit')).toBe(true)

    // Dynamic PLUGIN_ROOT directory name (e.g., marketplace ID or custom folder name)
    expect(resolvePluginDirName({ PLUGIN_ROOT: '/home/demo/.gemini/config/plugins/custom-tk-dir' })).toBe('custom-tk-dir')
    fs.writeFileSync(cfg, JSON.stringify({ plugins: { 'custom-tk-dir': { enabled: false } } }), 'utf8')
    expect(isPluginEnabledInConfig(cfg, 'custom-tk-dir')).toBe(false)
    const customCands = resolveCandidateDataDirs({ PLUGIN_ROOT: '/home/demo/.gemini/config/plugins/custom-tk-dir' }, dir)
    expect(customCands.some((p) => p.includes('custom-tk-dir'))).toBe(true)
  })

  it('resolves candidate data dirs deduplicated and persists store mutations atomically', () => {
    const dir = makeTempDir()
    const cands = resolveCandidateDataDirs({ PLUGIN_DATA: dir }, dir)
    expect(cands.length).toBeGreaterThanOrEqual(4)
    expect(cands.some((p) => p.includes('plugin_data'))).toBe(true)
    expect(cands.some((p) => p.includes('sidecar_data'))).toBe(true)

    const store = new ThreadKitStore(dir)
    store.toggleCollapsed('parent-1', true)
    store.recordLineage({
      childId: 'child-1',
      parentId: 'parent-1',
      forkTurnIndex: 3,
      createdAt: 100,
    })
    // Recording a new child automatically expands the parent so the branch is visible
    expect(store.getClientState().collapsedIds).not.toContain('parent-1')

    const b1 = store.toggleBookmark({ conversationId: 'parent-1', turnIndex: 2, label: 'Key insight' })
    expect(b1.added).toBe(true)
    const b2 = store.toggleBookmark({ conversationId: 'parent-1', turnIndex: 2 })
    expect(b2.added).toBe(false)

    store.updateSettings({ features: { branchHistory: false } })
    const reloaded = new ThreadKitStore(dir)
    expect(reloaded.getClientState().lineage['child-1'].forkTurnIndex).toBe(3)
    expect(reloaded.getClientState().settings.features.branchHistory).toBe(false)
    expect(reloaded.getClientState().bookmarks['parent-1']).toBeUndefined()
  })

  it('re-parents surviving grandchildren, marks top-level orphans detached (H-1), tracks hydration states (M-7), and cleans legacy snapshots (L-2)', () => {
    const dir = makeTempDir()
    const store = new ThreadKitStore(dir)
    store.recordLineage({ childId: 'mid', parentId: 'root', forkTurnIndex: 1, createdAt: 10 })
    store.recordLineage({ childId: 'leaf', parentId: 'mid', forkTurnIndex: 2, createdAt: 20 })
    const hydrationPath = store.writePendingHydration({
      conversationId: 'mid',
      sourceConversationId: 'root',
      sourceTitle: 'Root',
      forkTurnIndex: 1,
      systemMessage: 'ctx',
      createdAt: 10,
    })
    expect(fs.existsSync(hydrationPath)).toBe(true)
    expect(store.getClientState().pendingHydrationIds).toContain('mid')

    // Legacy history-snapshots dir cleanup
    const legacyDir = path.join(dir, 'history-snapshots')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'old.json'), '{}', 'utf8')
    store.cleanupLegacySnapshots()
    expect(fs.existsSync(legacyDir)).toBe(false)

    // Removing mid re-parents leaf -> root
    store.removeConversations(['mid'])
    const next = store.getClientState()
    expect(next.lineage['mid']).toBeUndefined()
    expect(next.lineage['leaf']?.parentId).toBe('root')
    expect(fs.existsSync(hydrationPath)).toBe(false)

    // Removing root marks now-orphaned leaf in detachedIds so host tags never resurrect it in a loop
    store.removeConversations(['root'])
    const afterRootDel = store.getClientState()
    expect(afterRootDel.lineage['leaf']).toBeUndefined()
    expect(afterRootDel.detachedIds).toContain('leaf')
  })
})
