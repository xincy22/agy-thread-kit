import { Window } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/core/settings.ts'
import type { ClientStateSnapshot, LineageEdge } from '../src/core/types.ts'
import { mountThreadKitRuntime } from '../src/ui/entry.ts'

const activeWindows: Window[] = []

function setupWorkspaceDom() {
  const win = new Window({ url: 'http://localhost:3000/c/conv-root' })
  activeWindows.push(win)
  const doc = win.document as unknown as Document

  doc.body.innerHTML = `
    <div id="app">
      <aside>
        <div data-testid="conversation-list-sidebar">
          <div data-testid="section-header">Conversations</div>
          <div data-sidebar-section-drop-id="main-section">
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-root" data-selected="true">
              <span class="truncate">主对话：架构设计</span>
            </div>
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1" data-selected="false">
              <span class="truncate">主对话 · 分支 1</span>
            </div>
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-b2" data-selected="false" data-running="true">
              <span class="truncate">主对话 · 分支 2</span>
            </div>
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1a" data-selected="false">
              <span class="truncate">分支 1 · 子试验</span>
            </div>
          </div>
        </div>
      </aside>
      <main>
        <div data-testid="conversation-view" data-cascade-id="conv-root">
          <div data-testid="agent-response">
            <div data-testid="planner-response-text">第一轮回复：确认基础方案。</div>
          </div>
          <div data-testid="agent-response">
            <div data-testid="planner-response-text">第二轮回复：完成核心代码实现。</div>
          </div>
          <div data-testid="agent-response">
            <div data-testid="planner-response-text">第三轮回复：当前仍在运行中...</div>
          </div>
          <div data-testid="agent-input-box">
            <button data-testid="input-cancel-button" type="button">Stop</button>
          </div>
        </div>
      </main>
    </div>
  `
  return { happyWin: win, win: win as unknown as globalThis.Window, doc }
}

afterEach(() => {
  while (activeWindows.length > 0) {
    const w = activeWindows.pop()!
    ;(w as unknown as { __agyThreadKit?: { destroy: () => void } }).__agyThreadKit?.destroy()
    w.close()
  }
})

describe('ui/features end-to-end', () => {
  it('mounts fork buttons on all completed historical AI responses (skipping streaming last response)', async () => {
    const { happyWin, win, doc } = setupWorkspaceDom()
    const runtime = mountThreadKitRuntime(doc, win)

    let state: ClientStateSnapshot = {
      lineage: {},
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }
    const calls: Array<{ action: string; params: Record<string, unknown> }> = []
    const navigatedTo: string[] = []

    runtime.setNavigateHandler((id) => navigatedTo.push(id))
    runtime.setTransport(async (action, params = {}) => {
      calls.push({ action, params })
      if (action === 'forkAtTurn') {
        const edge: LineageEdge = {
          childId: 'conv-new-fork',
          parentId: String(params.sourceConversationId),
          forkTurnIndex: Number(params.turnIndex),
          createdAt: 999,
        }
        state = {
          ...state,
          lineage: { ...state.lineage, 'conv-new-fork': edge },
        }
        return {
          ok: true,
          data: {
            conversationId: 'conv-new-fork',
            title: '主对话 · 分支 3',
            parentId: edge.parentId,
            forkTurnIndex: edge.forkTurnIndex,
          },
          state,
        }
      }
      if (action === 'toggleBookmark') {
        const turnIndex = Number(params.turnIndex)
        const cid = String(params.conversationId)
        const prev = state.bookmarks[cid] ?? []
        const exists = prev.some((b) => b.turnIndex === turnIndex)
        const nextList = exists
          ? prev.filter((b) => b.turnIndex !== turnIndex)
          : [
              ...prev,
              {
                id: `bm-${turnIndex}`,
                conversationId: cid,
                turnIndex,
                label: `Turn #${turnIndex}`,
                excerpt: String(params.excerpt || ''),
                createdAt: 100,
              },
            ]
        state = {
          ...state,
          bookmarks: { ...state.bookmarks, [cid]: nextList },
        }
        return { ok: true, state }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)

    // Turn 1 & Turn 2 are completed historical AI responses; Turn 3 is streaming (cancel button present)
    const forkBtns = doc.querySelectorAll('.atk-turn-fork-btn')
    expect(forkBtns).toHaveLength(2)
    expect(forkBtns[0].getAttribute('data-atk-turn')).toBe('1')
    expect(forkBtns[1].getAttribute('data-atk-turn')).toBe('2')

    // Hovering first historical fork button triggers zero-shift inline split track and Portal tooltip (without outer box border)
    forkBtns[0].dispatchEvent(new happyWin.Event('mouseenter') as unknown as Event)
    const firstBar = forkBtns[0].parentElement!
    const firstResp = firstBar.parentElement!
    expect(firstBar.getAttribute('data-atk-fork-hover')).toBe('1')
    expect(firstResp.getAttribute('data-atk-fork-target')).toBeNull()
    expect(firstBar.querySelector('.atk-fork-track-label')?.textContent).toContain('1')
    expect(forkBtns[0].getAttribute('data-atk-tip')).toContain('1')
    expect(forkBtns[0].getAttribute('data-atk-tip-kbd')).toBe('Shift')
    expect(forkBtns[0].getAttribute('data-atk-tip-sub')).toBeTruthy()
    expect(forkBtns[0].getAttribute('title')).toBeNull()
    expect(doc.querySelectorAll('.atk-cut-line')).toHaveLength(0)

    // Keyboard focus surfaces the delegated Portal tooltip with styled Shift kbd badge; pointerdown dismisses it
    forkBtns[0].dispatchEvent(new happyWin.FocusEvent('focusin', { bubbles: true }) as unknown as Event)
    const tipEl = doc.querySelector('.atk-tooltip')
    expect(tipEl?.querySelector('.atk-tooltip-main')?.textContent).toContain('1')
    expect(tipEl?.querySelector('.atk-kbd')?.textContent).toBe('Shift')
    doc.dispatchEvent(new happyWin.Event('pointerdown', { bubbles: true }) as unknown as Event)
    expect(doc.querySelector('.atk-tooltip')).toBeNull()

    forkBtns[0].dispatchEvent(new happyWin.Event('mouseleave') as unknown as Event)
    expect(firstBar.getAttribute('data-atk-fork-hover')).toBeNull()

    // Disabling turnFork leaves turnBookmarks mounted and cleans up fork tracks/attributes
    runtime.applyState({
      ...state,
      settings: {
        ...state.settings,
        features: { ...state.settings.features, turnFork: false },
      },
    })
    expect(doc.querySelectorAll('.atk-turn-fork-btn')).toHaveLength(0)
    expect(doc.querySelectorAll('.atk-fork-track')).toHaveLength(0)
    expect(doc.querySelectorAll('.atk-bookmark-btn')).toHaveLength(2)

    // Re-enable turnFork cleanly and restore fork button order before clicking
    runtime.applyState({
      ...state,
      settings: {
        ...state.settings,
        features: { ...state.settings.features, turnFork: true },
      },
    })
    const restoredForkBtns = doc.querySelectorAll('.atk-turn-fork-btn')
    expect(restoredForkBtns).toHaveLength(2)
    expect(restoredForkBtns[0].previousElementSibling?.classList.contains('atk-fork-track')).toBe(true)

    // Clicking first historical fork button forks from turn 1 and navigates
    ;(restoredForkBtns[0] as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.some((c) => c.action === 'forkAtTurn' && c.params.turnIndex === 1)).toBe(true)
    expect(navigatedTo).toEqual(['conv-new-fork'])

    // Clicking bookmark button on turn 2 adds bookmark and surfaces top pill
    const bmBtns = doc.querySelectorAll('.atk-bookmark-btn')
    expect(bmBtns).toHaveLength(2)
    ;(bmBtns[1] as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 10))
    expect(doc.querySelector('.atk-bookmark-summary-btn')?.textContent).toContain('1')
  })

  it('renders collapsible multi-level sidebar tree, breadcrumb switcher, bulk actions, and unmounts cleanly on feature toggle', async () => {
    const { win, doc } = setupWorkspaceDom()
    // Remove streaming button so all turns are idle
    doc.querySelector('[data-testid="input-cancel-button"]')?.remove()

    const runtime = mountThreadKitRuntime(doc, win)
    let state: ClientStateSnapshot = {
      lineage: {
        'conv-b1': { childId: 'conv-b1', parentId: 'conv-root', forkTurnIndex: 1, createdAt: 10 },
        'conv-b2': { childId: 'conv-b2', parentId: 'conv-root', forkTurnIndex: 2, createdAt: 20 },
        'conv-b1a': { childId: 'conv-b1a', parentId: 'conv-b1', forkTurnIndex: 1, createdAt: 30 },
      },
      detachedIds: [],
      collapsedIds: ['conv-root'],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }

    const navigated: string[] = []
    runtime.setNavigateHandler((id) => navigated.push(id))
    runtime.setTransport(async (action, params = {}) => {
      if (action === 'toggleCollapse') {
        const cid = String(params.conversationId)
        const set = new Set(state.collapsedIds)
        if (set.has(cid)) set.delete(cid)
        else set.add(cid)
        state = { ...state, collapsedIds: [...set] }
        return { ok: true, state }
      }
      if (action === 'setCollapseAll') {
        state = { ...state, collapsedIds: params.collapsed ? (params.parentIds as string[]) : [] }
        return { ok: true, state }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)

    // Collapsed parent shows branch count badge (3 descendants), running-child dot, and hover-only bulk archive wrapper
    const rootNativeRow = doc.querySelector('[data-cascade-id="conv-root"]')!
    expect(rootNativeRow.classList.contains('atk-tree-parent-row')).toBe(true)
    expect(rootNativeRow.querySelector('.atk-tree-lead .atk-tree-chevron')).toBeTruthy()
    expect(rootNativeRow.querySelector('.atk-branch-badge')?.textContent).toContain('3')
    expect(rootNativeRow.querySelector('.atk-tree-parent-meta .atk-running-dot')).toBeTruthy()
    expect(rootNativeRow.querySelector('.atk-tree-parent-hover-actions .atk-tree-icon-btn')).toBeTruthy()
    expect(doc.getElementById('atk-hide-attached-children-css')?.textContent).toContain('conv-b1a')

    // Bulk Expand/Collapse buttons mount inline inside host [data-testid="section-header"] with bottom-positioned tip
    const headerHost = doc.querySelector('[data-testid="section-header"]')!
    expect(headerHost.getAttribute('data-atk-header-host')).toBe('1')
    const toolBtns = headerHost.querySelectorAll('.atk-tree-tool-btn')
    expect(toolBtns).toHaveLength(2)
    expect(toolBtns[0].textContent).toBe('')
    expect(toolBtns[0].getAttribute('data-atk-tip')).toBeTruthy()
    expect(toolBtns[0].getAttribute('data-atk-tip-pos')).toBe('bottom')

    // Detaching all children cleans up nested root .atk-tree-children containers inside wrapped host sections
    runtime.applyState({
      ...state,
      detachedIds: ['conv-b1', 'conv-b2', 'conv-b1a'],
    })
    expect(doc.querySelectorAll('[data-atk-root-children="1"]')).toHaveLength(0)

    // Restore children before verifying tree rows & expand toggle
    runtime.applyState(state)

    // Nested child rows align via .atk-tree-lead (parent gets chevron, leaves get subtle fork icon)
    const treeRows = doc.querySelectorAll('.atk-tree-row')
    expect(treeRows).toHaveLength(3)
    expect(doc.querySelectorAll('.atk-tree-row .atk-tree-lead')).toHaveLength(3)
    expect(doc.querySelectorAll('.atk-tree-row .atk-tree-leaf-icon')).toHaveLength(2)

    // Top breadcrumb strip shows root + child pills and navigates on click
    const branchPills = doc.querySelectorAll('.atk-breadcrumb-inner .atk-branch-pill')
    expect(branchPills.length).toBeGreaterThanOrEqual(3)
    ;(branchPills[1] as HTMLButtonElement).click()
    expect(navigated).toEqual(['conv-b1'])

    // Click chevron on native root row expands the tree
    const chevron = rootNativeRow.querySelector('.atk-tree-chevron') as HTMLButtonElement
    chevron.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(state.collapsedIds).toEqual([])
    expect(doc.querySelector('.atk-tree-children')?.getAttribute('data-collapsed')).toBe('false')

    // Feature flag toggle: disabling breadcrumbBar & turnBookmarks removes only their UI cleanly
    runtime.applyState({
      ...state,
      settings: {
        ...state.settings,
        features: {
          ...state.settings.features,
          breadcrumbBar: false,
          turnBookmarks: false,
        },
      },
    })
    expect(doc.querySelector('.atk-breadcrumb-inner')).toBeNull()
    expect(doc.querySelector('.atk-bookmark-btn')).toBeNull()
    expect(doc.querySelectorAll('.atk-turn-fork-btn').length).toBe(3)
  })
})
