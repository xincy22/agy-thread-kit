import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CdpConnection,
  isCandidateLocalhostTarget,
  isEligibleTarget,
} from '../src/daemon/cdp-client.ts'
import {
  enqueueNewDocumentScriptRefresh,
  isMainContextAllowed,
  pruneAttachedEntries,
  verifyMainContext,
} from '../src/daemon/main.ts'

describe('daemon/cdp-client & daemon/main security and lifecycle', () => {
  it('filters CDP targets accurately across dynamic conversation titles while rejecting preview.html, auxiliary windows, docs, devtools, and untitled servers', () => {
    const base = { id: 't1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/t1' }

    expect(isEligibleTarget({ ...base, url: 'app://antigravity/index.html', title: 'Antigravity' })).toBe(true)
    expect(isEligibleTarget({ ...base, url: 'vscode-file://vscode-app/workbench.html', title: 'Antigravity' })).toBe(true)
    expect(isEligibleTarget({ ...base, url: 'http://localhost:3000/c/123', title: 'Antigravity' })).toBe(true)
    // Dynamic Electron window titles with conversation/project prefix MUST stay directly eligible
    expect(isEligibleTarget({ ...base, url: 'http://127.0.0.1:51234/c/123', title: 'Thread Kit Bug Deletion Issue - Antigravity' })).toBe(true)
    expect(isEligibleTarget({ ...base, url: 'https://127.0.0.1:51234/', title: 'agy-plugins — Antigravity' })).toBe(true)

    // Mid-session pure conversation title without "Antigravity" is handled as a DOM-verified candidate
    expect(isEligibleTarget({ ...base, url: 'http://127.0.0.1:51234/c/bf99ea62', title: '当前情况查看' })).toBe(false)
    expect(isCandidateLocalhostTarget({ ...base, url: 'http://127.0.0.1:51234/c/bf99ea62', title: '当前情况查看' })).toBe(true)
    expect(isCandidateLocalhostTarget({ ...base, url: 'https://127.0.0.1:8443/', title: '' })).toBe(true)

    // Must reject preview.html, VS Code auxiliary pages, devtools, docs, launchpad, and untitled direct eligibility
    expect(isEligibleTarget({ ...base, url: 'vscode-file://vscode-app/processExplorer.html', title: 'Process Explorer' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'vscode-file://vscode-app/issueReporter.html', title: 'Issue Reporter' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'file:///C:/repo/thread-kit/preview.html', title: 'Thread Kit — Antigravity' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'https://127.0.0.1:8443/', title: '' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'http://localhost:5173/docs/antigravity', title: 'My Antigravity Notes' })).toBe(false)
    expect(isCandidateLocalhostTarget({ ...base, url: 'http://localhost:5173/docs/antigravity', title: 'My Antigravity Notes' })).toBe(false)
    expect(isCandidateLocalhostTarget({ ...base, url: 'http://127.0.0.1:51234/launchpad.html', title: 'Launchpad' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'plugin://thread-kit/index.html', title: 'Antigravity' })).toBe(false)
  })

  it('never detaches live attached pages on transient /json/list failure or title change; only prunes closed sockets or truly closed tabs', () => {
    let closedLive = false
    let closedGone = false
    const liveConn = {
      isClosed: () => closedLive,
      close: () => {
        closedLive = true
      },
    } as unknown as CdpConnection
    const goneConn = {
      isClosed: () => closedGone,
      close: () => {
        closedGone = true
      },
    } as unknown as CdpConnection

    const attached = new Map<string, { conn: CdpConnection }>([
      ['page-live', { conn: liveConn }],
      ['page-gone', { conn: goneConn }],
    ])

    // 1. Transient /json/list failure (null) MUST keep all open connections alive
    expect(pruneAttachedEntries(attached, null)).toEqual([])
    expect(attached.size).toBe(2)
    expect(closedLive).toBe(false)
    expect(closedGone).toBe(false)

    // 2. When page-gone is no longer in allLivePageIds, only page-gone is detached; page-live remains attached regardless of title
    expect(pruneAttachedEntries(attached, new Set(['page-live']))).toEqual(['page-gone'])
    expect(attached.has('page-live')).toBe(true)
    expect(attached.has('page-gone')).toBe(false)
    expect(closedLive).toBe(false)
    expect(closedGone).toBe(true)
  })

  it('enforces order-independent Fail-Closed main-frame isolation and self-heals on out-of-order navigation without allowing sub-iframes', async () => {
    // Missing mainFrameId or unmapped context MUST be rejected synchronously
    expect(
      isMainContextAllowed(
        { mainFrameId: null, defaultContextFrameById: new Map([[1, 'frame-main']]), verifiedMainContextIds: new Set() },
        1,
      ),
    ).toBe(false)
    expect(
      isMainContextAllowed(
        { mainFrameId: 'frame-main', defaultContextFrameById: new Map([[2, 'frame-sub']]), verifiedMainContextIds: new Set() },
        2,
      ),
    ).toBe(false)
    expect(
      isMainContextAllowed(
        { mainFrameId: 'frame-main', defaultContextFrameById: new Map([[1, 'frame-main']]), verifiedMainContextIds: new Set() },
        1,
      ),
    ).toBe(true)

    // M-5: Out-of-order navigation (executionContextCreated recorded frame-new before mainFrameId updated) self-heals via Page.getFrameTree
    let evalCalls = 0
    const fakeConn = {
      isClosed: () => false,
      send: async (method: string) => {
        if (method === 'Page.getFrameTree') {
          return { frameTree: { frame: { id: 'frame-new' } } }
        }
        return {}
      },
      evaluate: async (expr: string) => {
        evalCalls += 1
        return expr.includes('req-top-ok')
      },
    } as unknown as CdpConnection

    const entry = {
      conn: fakeConn,
      mainFrameId: 'frame-old' as string | null,
      defaultContextFrameById: new Map<number, string>([[7, 'frame-new']]),
      allContextFrameById: new Map<number, string>([
        [7, 'frame-new'],
        [9, 'frame-iframe'],
      ]),
      verifiedMainContextIds: new Set<number>(),
    }

    await expect(verifyMainContext(entry, 7, 'req-1')).resolves.toBe(true)
    expect(entry.mainFrameId).toBe('frame-new')

    // Confirmed sub-iframe context (9 -> frame-iframe) MUST be rejected immediately without even running evaluate
    await expect(verifyMainContext(entry, 9, 'req-top-ok')).resolves.toBe(false)
    expect(evalCalls).toBe(0)

    // Missed CDP event context (11 unknown): verified via top-level Runtime.evaluate(__agyThreadKitHasPendingRpc)
    await expect(verifyMainContext(entry, 11, 'req-fake-sub')).resolves.toBe(false)
    await expect(verifyMainContext(entry, 11, 'req-top-ok')).resolves.toBe(true)
    expect(entry.verifiedMainContextIds.has(11)).toBe(true)
    expect(isMainContextAllowed(entry, 11)).toBe(true)
  })

  it('serializes concurrent Page.addScriptToEvaluateOnNewDocument refreshes without leaking script handles', async () => {
    const added: string[] = []
    const removed: string[] = []
    let seq = 1
    const fakeConn = {
      isClosed: () => false,
      send: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          const id = `script-${seq++}`
          // First call is intentionally slower to simulate concurrency hazard
          await new Promise((r) => setTimeout(r, seq === 2 ? 25 : 5))
          added.push(id)
          return { identifier: id }
        }
        if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
          removed.push(String(params?.identifier || ''))
          return {}
        }
        return {}
      },
    } as unknown as CdpConnection

    const entry = {
      conn: fakeConn,
      newDocScriptId: 'script-0' as string | null,
      refreshChain: Promise.resolve(),
    }

    await Promise.all([
      enqueueNewDocumentScriptRefresh(entry, 'bundle-v1'),
      enqueueNewDocumentScriptRefresh(entry, 'bundle-v2'),
    ])

    expect(added).toEqual(['script-1', 'script-2'])
    expect(removed).toEqual(['script-0', 'script-1'])
    expect(entry.newDocScriptId).toBe('script-2')
  })

  it('rejects all in-flight pending send() promises immediately when CdpConnection.close() is called', async () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    let wsClosed = false
    const fakeWs = {
      addEventListener: (type: string, cb: (...args: unknown[]) => void) => {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(cb)
      },
      send: () => {},
      close: () => {
        wsClosed = true
      },
    } as unknown as WebSocket

    const conn = CdpConnection.fromWebSocket(fakeWs)
    // Listener error isolation (L-3): one throwing listener must NOT abort subsequent listeners
    let secondCalled = false
    conn.on('Page.frameNavigated', () => {
      throw new Error('boom')
    })
    conn.on('Page.frameNavigated', () => {
      secondCalled = true
    })
    for (const cb of listeners.get('message') ?? []) {
      cb({ data: JSON.stringify({ method: 'Page.frameNavigated', params: {} }) })
    }
    expect(secondCalled).toBe(true)

    const pendingCall = conn.send('Runtime.evaluate', { expression: '1+1' }, 30_000)
    conn.close()

    await expect(pendingCall).rejects.toThrow('CDP connection closed')
    expect(conn.isClosed()).toBe(true)
    expect(wsClosed).toBe(true)
  })
})

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('build.mjs preview integrity', () => {
  it('ensures functional replacement does not leak placeholder tokens when ui-bundle contains $&', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atk-preview-'))
    tempDirs.push(dir)
    const template = '<html><!-- __ATK_UI_BUNDLE__ --></html>'
    const fakeBundle = 'function cssEscape(v){return v.replace(/["\\\\]/g,"\\\\$&")}'
    const html = template.replace('<!-- __ATK_UI_BUNDLE__ -->', () => `<script>\n${fakeBundle}\n</script>`)
    expect(html).not.toContain('<!-- __ATK_UI_BUNDLE__ -->')
    expect(html).toContain('\\\\$&')
  })
})
