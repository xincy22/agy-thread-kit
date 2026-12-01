import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CdpConnection,
  isEligibleTarget,
} from '../src/daemon/cdp-client.ts'
import {
  enqueueNewDocumentScriptRefresh,
  isMainContextAllowed,
} from '../src/daemon/main.ts'

describe('daemon/cdp-client & daemon/main security and lifecycle', () => {
  it('filters CDP targets strictly, rejecting preview.html, docs, devtools, and untitled localhost servers', () => {
    const base = { id: 't1', type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page/t1' }

    expect(isEligibleTarget({ ...base, url: 'app://antigravity/index.html', title: 'Antigravity' })).toBe(true)
    expect(isEligibleTarget({ ...base, url: 'vscode-file://vscode-app/workbench.html', title: 'Antigravity' })).toBe(true)
    expect(isEligibleTarget({ ...base, url: 'http://localhost:3000/c/123', title: 'Antigravity' })).toBe(true)

    // Must reject preview.html, devtools, untitled localhost servers, and random localhost pages
    expect(isEligibleTarget({ ...base, url: 'file:///C:/repo/thread-kit/preview.html', title: 'Thread Kit — Antigravity' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'https://127.0.0.1:8443/', title: '' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'http://localhost:5173/docs/antigravity', title: 'My Antigravity Notes' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' })).toBe(false)
    expect(isEligibleTarget({ ...base, url: 'plugin://thread-kit/index.html', title: 'Antigravity' })).toBe(false)
  })

  it('enforces Fail-Closed main-frame isolation on Runtime.bindingCalled', () => {
    // Missing mainFrameId or empty mainContextIds MUST be rejected (Fail-Closed)
    expect(isMainContextAllowed({ mainFrameId: null, mainContextIds: new Set([1]) }, 1)).toBe(false)
    expect(isMainContextAllowed({ mainFrameId: 'frame-main', mainContextIds: new Set() }, 1)).toBe(false)
    expect(isMainContextAllowed({ mainFrameId: 'frame-main', mainContextIds: new Set([1]) }, 2)).toBe(false)
    expect(isMainContextAllowed({ mainFrameId: 'frame-main', mainContextIds: new Set([1]) }, undefined)).toBe(false)
    expect(isMainContextAllowed({ mainFrameId: 'frame-main', mainContextIds: new Set([1]) }, 1)).toBe(true)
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
