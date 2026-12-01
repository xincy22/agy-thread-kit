import { Window } from 'happy-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/core/settings.ts'
import type { ClientStateSnapshot, LineageEdge } from '../src/core/types.ts'
import { mountThreadKitRuntime } from '../src/ui/entry.ts'
import { resolveUiLocale } from '../src/ui/i18n.ts'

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
    expect(firstBar.querySelector('.atk-fork-track-label')?.textContent).toContain('在此分叉')
    expect(forkBtns[0].getAttribute('data-atk-tip')).toContain('创建分支')
    expect(forkBtns[0].getAttribute('data-atk-tip-kbd')).toBe('Shift')
    expect(forkBtns[0].getAttribute('data-atk-tip-sub')).toBeTruthy()
    expect(forkBtns[0].getAttribute('title')).toBeNull()
    expect(doc.querySelectorAll('.atk-cut-line')).toHaveLength(0)

    // Keyboard focus surfaces the delegated Portal tooltip with styled Shift kbd badge; pointerdown dismisses it
    forkBtns[0].dispatchEvent(new happyWin.FocusEvent('focusin', { bubbles: true }) as unknown as Event)
    const tipEl = doc.querySelector('.atk-tooltip')
    expect(tipEl?.querySelector('.atk-tooltip-main')?.textContent).toContain('创建分支')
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

  it('isolates child right-click from parent context menu, deletes only child branch, avoids Projects header, and prevents stale row reuse closures', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/conv-b1' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    doc.body.innerHTML = `
      <div id="app">
        <aside>
          <div data-testid="conversation-list-sidebar">
            <div data-testid="section-header" data-title="Projects">Projects</div>
            <div data-testid="section-header" data-title="Conversations">Conversations</div>
            <div data-sidebar-section-drop-id="main-section">
              <div class="host-context-trigger" data-host-parent-trigger="conv-root">
                <div data-testid="conversation-row-sidebar" data-cascade-id="conv-root" data-selected="false">
                  <span class="truncate">父会话：主开发线</span>
                </div>
              </div>
              <div class="host-context-trigger" data-host-parent-trigger="conv-b1">
                <div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1" data-selected="true">
                  <span class="truncate">父会话 · 分支 1</span>
                </div>
              </div>
              <div class="host-context-trigger" data-host-parent-trigger="conv-other">
                <div data-testid="conversation-row-sidebar" data-cascade-id="conv-other" data-selected="false">
                  <span class="truncate">另一个父会话</span>
                </div>
              </div>
              <div class="host-context-trigger" data-host-parent-trigger="conv-other-child">
                <div data-testid="conversation-row-sidebar" data-cascade-id="conv-other-child" data-selected="false">
                  <span class="truncate">另一个子分支</span>
                </div>
              </div>
            </div>
          </div>
        </aside>
        <main>
          <button type="button" aria-label="Stop background server">Stop</button>
          <div data-testid="conversation-view" data-cascade-id="conv-b1">
            <div data-testid="agent-response">
              <div data-testid="planner-response-text">已完成回复。</div>
            </div>
            <div data-testid="agent-input-box"></div>
          </div>
        </main>
      </div>
    `

    const parentTrigger = doc.querySelector('[data-host-parent-trigger="conv-root"]')!
    let parentContextMenuFired = 0
    parentTrigger.addEventListener('contextmenu', () => {
      parentContextMenuFired += 1
    })

    const runtime = mountThreadKitRuntime(doc, win)
    let state: ClientStateSnapshot = {
      lineage: {
        'conv-b1': { childId: 'conv-b1', parentId: 'conv-root', forkTurnIndex: 2, createdAt: 10 },
        'conv-other-child': { childId: 'conv-other-child', parentId: 'conv-other', forkTurnIndex: 1, createdAt: 20 },
      },
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }
    const calls: Array<{ action: string; params: Record<string, unknown> }> = []
    const navigated: string[] = []
    runtime.setNavigateHandler((id) => navigated.push(id))
    runtime.setTransport(async (action, params = {}) => {
      calls.push({ action, params })
      if (action === 'archiveBranches') {
        const ids = (params.conversationIds as string[]) || []
        const nextLin = { ...state.lineage }
        for (const id of ids) delete nextLin[id]
        state = { ...state, lineage: nextLin }
        return { ok: true, data: { processedIds: ids, failedIds: [] }, state }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)

    // 1) Global unrelated "Stop" button must NOT hide Fork button on idle conversation
    expect(doc.querySelectorAll('.atk-turn-fork-btn')).toHaveLength(1)

    // 2) Bulk toolbar must attach to Conversations header, NEVER Projects header
    const projHeader = doc.querySelector('[data-title="Projects"]')!
    const convHeader = doc.querySelector('[data-title="Conversations"]')!
    expect(projHeader.querySelector('.atk-tree-toolbar')).toBeNull()
    expect(convHeader.querySelector('.atk-tree-toolbar')).toBeTruthy()

    // 3) Child tree box must be mounted OUTSIDE parent's single-row context-menu wrapper
    const childBox = doc.querySelector('.atk-tree-children[data-atk-parent-id="conv-root"]')!
    expect(childBox).toBeTruthy()
    expect(parentTrigger.contains(childBox)).toBe(false)
    expect(parentTrigger.nextElementSibling).toBe(childBox)

    // 4) Right-clicking child row opens thread-kit menu without triggering parent contextmenu, and deletes ONLY child
    const childRow = childBox.querySelector('.atk-tree-row[data-atk-tree-id="conv-b1"]')!
    childRow.dispatchEvent(new happyWin.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }) as unknown as Event)
    expect(parentContextMenuFired).toBe(0)

    const delMenuItem = doc.querySelector('.atk-menu-item[data-atk-menu-id="delete"]') as HTMLButtonElement | null
    expect(delMenuItem).toBeTruthy()
    delMenuItem!.click()

    // Confirm dialog names exact child branch and deletes ONLY conv-b1, then navigates back to conv-root
    const confirmDangerBtn = doc.querySelector('.atk-popover-form .atk-btn-danger') as HTMLButtonElement | null
    expect(confirmDangerBtn).toBeTruthy()
    expect(doc.querySelector('.atk-popover-desc')?.textContent).toContain('父会话 · 分支 1')
    confirmDangerBtn!.click()
    await new Promise((r) => setTimeout(r, 10))

    expect(calls).toContainEqual({
      action: 'archiveBranches',
      params: { conversationIds: ['conv-b1'], mode: 'delete' },
    })
    expect(navigated).toEqual(['conv-root'])

    // 5) Reusing a native row DOM node for a different parent must NOT keep stale chevron/archive closures
    const reusedNativeRow = doc.querySelector('[data-cascade-id="conv-other"]') as HTMLElement
    // First collapse conv-other via its chevron
    ;(reusedNativeRow.querySelector('.atk-tree-chevron') as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls[calls.length - 1]).toEqual({
      action: 'toggleCollapse',
      params: { conversationId: 'conv-other' },
    })

    // Simulate virtual list reusing the same DOM node for conv-root (with a new child)
    reusedNativeRow.setAttribute('data-cascade-id', 'conv-root')
    doc.querySelector('[data-host-parent-trigger="conv-root"]')?.remove()
    state = {
      ...state,
      lineage: {
        'conv-other-child': { childId: 'conv-other-child', parentId: 'conv-root', forkTurnIndex: 1, createdAt: 30 },
      },
    }
    runtime.applyState(state)
    ;(reusedNativeRow.querySelector('.atk-tree-chevron') as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls[calls.length - 1]).toEqual({
      action: 'toggleCollapse',
      params: { conversationId: 'conv-root' },
    })
  })

  it('keeps virtualized tree aligned inside data-index while blocking ancestor contextmenu, ignores owned title spans, and hydrates latest state on reload', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/v-root' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    doc.body.innerHTML = `
      <aside>
        <div data-testid="conversation-list-sidebar">
          <div class="virtual-list relative">
            <div data-index="0" style="position: absolute; transform: translateY(33px);">
              <div class="radix-context-trigger">
                <div data-testid="conversation-row-sidebar" data-cascade-id="v-root" data-selected="true">
                  <span>真实根标题</span>
                </div>
              </div>
            </div>
            <div data-index="1" style="position: absolute; transform: translateY(66px);">
              <div data-testid="conversation-row-sidebar" data-cascade-id="v-child" data-selected="false">
                <span>真实子标题</span>
              </div>
            </div>
          </div>
        </div>
      </aside>
    `

    const virtualSlot = doc.querySelector('[data-index="0"]')!
    const ctxTrigger = doc.querySelector('.radix-context-trigger')!
    let ancestorCtxCount = 0
    virtualSlot.addEventListener('contextmenu', () => {
      ancestorCtxCount += 1
    })
    ctxTrigger.addEventListener('contextmenu', () => {
      ancestorCtxCount += 1
    })

    // Simulate reload where CDP binding __agyThreadKitCall is already present and daemon holds live state
    const liveState: ClientStateSnapshot = {
      lineage: {
        'v-child': { childId: 'v-child', parentId: 'v-root', forkTurnIndex: 1, createdAt: 10 },
      },
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }
    ;(win as unknown as Record<string, unknown>).__agyThreadKitCall = (raw: string) => {
      const req = JSON.parse(raw) as { id: string; action: string }
      if (req.action === 'getState') {
        const resolve = (win as unknown as Record<string, (id: string, res: unknown) => void>)
          .__agyThreadKitResolveRpc
        resolve?.(req.id, { ok: true, data: liveState, state: liveState })
      }
    }

    const runtime = mountThreadKitRuntime(doc, win)
    await new Promise((r) => setTimeout(r, 20))

    // Reload auto-hydrated state from daemon without manual applyState
    expect(runtime.getState().lineage['v-child']?.parentId).toBe('v-root')

    // Box escaped ctxTrigger (outside ContextMenu.Trigger) yet stayed inside virtualSlot (preserving translateY)
    const box = doc.querySelector('.atk-tree-children[data-atk-parent-id="v-root"]')!
    expect(box).toBeTruthy()
    expect(ctxTrigger.contains(box)).toBe(false)
    expect(virtualSlot.contains(box)).toBe(true)

    // Right-clicking child inside virtualSlot must NEVER trigger ancestor contextmenu listeners
    const childRow = box.querySelector('.atk-tree-row[data-atk-tree-id="v-child"]')!
    childRow.dispatchEvent(new happyWin.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }) as unknown as Event)
    expect(ancestorCtxCount).toBe(0)

    // extractRowTitle must still read host title, never our prepended .atk-tree-lead or .atk-branch-badge
    const convs = runtime.host.readConversations('Untitled')
    expect(convs.find((c) => c.id === 'v-root')?.title).toBe('真实根标题')
  })

  it('ignores obsidian-prism data-ag-cs-lang="auto", renders 3-level breadcrumbs with ancestors and children, and supports bookmark removal/error toast', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/conv-b1' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    doc.documentElement.lang = 'zh-CN'
    doc.documentElement.setAttribute('data-ag-cs-lang', 'auto')
    expect(resolveUiLocale('auto', doc)).toBe('zh-CN')

    doc.body.innerHTML = `
      <aside>
        <div data-testid="conversation-list-sidebar">
          <div data-sidebar-section-drop-id="main">
            <div class="host-row-wrap"><div data-testid="conversation-row-sidebar" data-cascade-id="conv-root"><span class="truncate">主线</span></div></div>
            <div class="host-row-wrap"><div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1" data-selected="true"><span class="truncate">分支 1</span></div></div>
            <div class="host-row-wrap"><div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1a"><span class="truncate">孙分支 1a</span></div></div>
          </div>
        </div>
      </aside>
      <main>
        <div data-testid="conversation-view" data-cascade-id="conv-b1">
          <div data-testid="agent-response"><div data-testid="planner-response-text">回复一</div></div>
        </div>
      </main>
    `

    const runtime = mountThreadKitRuntime(doc, win)
    let state: ClientStateSnapshot = {
      lineage: {
        'conv-b1': { childId: 'conv-b1', parentId: 'conv-root', forkTurnIndex: 1, createdAt: 10 },
        'conv-b1a': { childId: 'conv-b1a', parentId: 'conv-b1', forkTurnIndex: 1, createdAt: 20 },
      },
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {
        'conv-b1': [{ id: 'bm-1', conversationId: 'conv-b1', turnIndex: 1, label: '要点', excerpt: '回复一', createdAt: 1 }],
      },
      settings: { ...DEFAULT_SETTINGS, language: 'auto' },
    }
    const calls: Array<{ action: string; params: Record<string, unknown> }> = []
    runtime.setTransport(async (action, params = {}) => {
      calls.push({ action, params })
      if (action === 'forkAtTurn') {
        return { ok: false, error: 'backend unavailable', state }
      }
      if (action === 'toggleBookmark') {
        state = { ...state, bookmarks: {} }
        return { ok: true, state }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)

    // Hidden child wrapper collapses cleanly via data-atk-hidden-child="1"
    const childWrapper = doc.querySelector('[data-cascade-id="conv-b1"]')?.parentElement
    expect(childWrapper?.getAttribute('data-atk-hidden-child')).toBe('1')

    // Intermediate node conv-b1 shows BOTH ancestor (conv-root) AND child (conv-b1a) in breadcrumb bar
    const crumbBar = doc.querySelector('.atk-breadcrumb-inner')!
    expect(crumbBar.textContent).toContain('主线')
    expect(crumbBar.textContent).toContain('分支 1')
    expect(crumbBar.textContent).toContain('孙分支 1a')

    // Grandchild conv-b1a shows full ancestor chain (主线 / 分支 1 / 孙分支 1a)
    happyWin.history.replaceState({}, '', '/c/conv-b1a')
    runtime.sync()
    const grandchildCrumbs = doc.querySelectorAll('.atk-breadcrumb-inner .atk-crumb-parent')
    expect(grandchildCrumbs).toHaveLength(2)
    expect(grandchildCrumbs[0].getAttribute('data-atk-crumb-id')).toBe('conv-root')
    expect(grandchildCrumbs[1].getAttribute('data-atk-crumb-id')).toBe('conv-b1')

    // Switch back to conv-b1 and test bookmark dropdown fork error toast & direct remove button
    happyWin.history.replaceState({}, '', '/c/conv-b1')
    runtime.sync()
    ;(doc.querySelector('.atk-bookmark-summary-btn') as HTMLButtonElement).click()
    const forkFromBm = doc.querySelector('.atk-bm-actions .atk-btn-primary') as HTMLButtonElement
    forkFromBm.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(doc.querySelector('.atk-toast[data-tone="error"]')?.textContent).toContain('backend unavailable')

    ;(doc.querySelector('.atk-bookmark-summary-btn') as HTMLButtonElement).click()
    const removeBmBtn = doc.querySelector('[data-atk-bm-remove="1"]') as HTMLButtonElement
    expect(removeBmBtn).toBeTruthy()
    removeBmBtn.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(calls.some((c) => c.action === 'toggleBookmark' && c.params.turnIndex === 1)).toBe(true)
    expect(doc.querySelector('.atk-bookmark-summary-btn')).toBeNull()
  })

  it('renders inherited branch history inside empty branch viewport, supports collapse & parent jump, and keeps native turn indexing clean', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/conv-b1' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    doc.body.innerHTML = `
      <div id="app">
        <aside>
          <div data-testid="conversation-list-sidebar">
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-root" data-selected="false">
              <span class="truncate">UI 重新设计</span>
            </div>
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-b1" data-selected="true">
              <span class="truncate">UI 重新设计 · 分支 1</span>
            </div>
          </div>
        </aside>
        <main>
          <div data-testid="conversation-view" data-cascade-id="conv-b1">
            <div data-testid="autoscroll-viewport">
              <div class="mx-auto w-full">
                <div class="relative flex flex-col"></div>
              </div>
            </div>
            <div data-testid="agent-input-box"></div>
          </div>
        </main>
      </div>
    `

    const runtime = mountThreadKitRuntime(doc, win)
    const navigated: string[] = []
    runtime.setNavigateHandler((id) => navigated.push(id))

    const state: ClientStateSnapshot = {
      lineage: {
        'conv-b1': { childId: 'conv-b1', parentId: 'conv-root', forkTurnIndex: 2, createdAt: 10 },
      },
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }

    runtime.setTransport(async (action, params = {}) => {
      if (action === 'getInheritedHistory' && params.conversationId === 'conv-b1') {
        return {
          ok: true,
          data: {
            conversationId: 'conv-b1',
            parentId: 'conv-root',
            parentTitle: 'UI 重新设计',
            forkTurnIndex: 2,
            hydrated: false,
            turns: [
              {
                sourceConversationId: 'conv-root',
                sourceTitle: 'UI 重新设计',
                turnIndex: 1,
                userText: '帮我重做界面',
                assistantText: '**改动重点**\n- 支持 `light` 与 `dark`\n- 预览：[redesign.html](file:///c:/demo/redesign.html)\n\n```ts\nconst x = 1\n```',
                toolNames: ['read_file', 'write_file'],
              },
              {
                sourceConversationId: 'conv-root',
                sourceTitle: 'UI 重新设计',
                turnIndex: 2,
                userText: '补上平板和手机端',
                assistantText: '已补齐平板和移动端响应式布局。',
                toolNames: [],
              },
            ],
          },
          state,
        }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)
    await new Promise((r) => setTimeout(r, 90))

    // Mounted inside div.mx-auto with data-atk-in-column="1"
    const historyEl = doc.querySelector('.atk-branch-history')!
    expect(historyEl).toBeTruthy()
    expect(historyEl.parentElement?.classList.contains('mx-auto')).toBe(true)
    expect(historyEl.getAttribute('data-atk-in-column')).toBe('1')
    expect(historyEl.querySelector('.atk-hist-status-pill')?.textContent).toContain('自动注入上下文')
    expect(historyEl.querySelectorAll('.atk-hist-turn')).toHaveLength(2)
    expect(historyEl.querySelector('.atk-hist-user-bubble')?.textContent).toBe('帮我重做界面')
    expect(historyEl.querySelector('.atk-hist-tools')?.textContent).toContain('read_file')
    expect(historyEl.querySelector('.atk-hist-assistant strong')?.textContent).toBe('改动重点')
    expect(historyEl.querySelector('.atk-hist-assistant .atk-md-inline-code')?.textContent).toBe('light')
    expect(historyEl.querySelector('.atk-hist-assistant .atk-md-file-pill')?.textContent).toBe('redesign.html')
    expect(historyEl.querySelector('.atk-hist-assistant pre code')?.textContent).toBe('const x = 1')
    expect(historyEl.querySelector('.atk-hist-divider-pill')?.textContent).toContain('分叉自「UI 重新设计」')
    // Sidebar branch rows keep clean visuals without #N turn badges
    expect(doc.querySelector('.atk-tree-turn-tag')).toBeNull()

    // Inherited turns must NEVER pollute native [data-testid="agent-response"] queries
    expect(doc.querySelectorAll('[data-testid="agent-response"]')).toHaveLength(0)

    // Clicking collapse button folds the history body
    const headerBtns = historyEl.querySelectorAll('.atk-hist-header-btn')
    ;(headerBtns[0] as HTMLButtonElement).click()
    expect(navigated).toEqual(['conv-root'])
    ;(headerBtns[1] as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 90))
    expect(doc.querySelector('.atk-branch-history')?.getAttribute('data-collapsed')).toBe('true')

    // Switching to root conversation removes branch history cleanly
    happyWin.history.replaceState({}, '', '/c/conv-root')
    doc.querySelector('[data-testid="conversation-view"]')?.setAttribute('data-cascade-id', 'conv-root')
    runtime.sync()
    expect(doc.querySelector('.atk-branch-history')).toBeNull()
  })

  it('resolves real turn numbers for lazy-loaded long conversations and passes text hints on fork', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/conv-long' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    // Only turns #19 and #20 are mounted in the DOM (simulating Antigravity lazy-loading)
    doc.body.innerHTML = `
      <div id="app">
        <aside>
          <div data-testid="conversation-list-sidebar">
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-long" data-selected="true">
              <span class="truncate">当前情况查看</span>
            </div>
          </div>
        </aside>
        <main>
          <div data-testid="conversation-view" data-cascade-id="conv-long">
            <div data-testid="autoscroll-viewport">
              <div class="mx-auto w-full">
                <div data-testid="user-input-step"><div data-testid="user-message-bubble">请审查第 19 轮改动</div></div>
                <div data-testid="agent-response">
                  <div data-testid="planner-response-text">第 19 轮审查完成，核心调度逻辑正常。</div>
                </div>
                <div data-testid="user-input-step"><div data-testid="user-message-bubble">好，就这样做</div></div>
                <div data-testid="agent-response">
                  <div data-testid="planner-response-text">已彻底切换为极简异步执行器，看完告诉我那几处不稳定点怎么定夺。</div>
                </div>
              </div>
            </div>
            <div data-testid="agent-input-box"></div>
          </div>
        </main>
      </div>
    `

    const runtime = mountThreadKitRuntime(doc, win)
    const state: ClientStateSnapshot = {
      lineage: {},
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }
    const forkCalls: Array<Record<string, unknown>> = []

    const turnsMeta = Array.from({ length: 20 }, (_, i) => {
      const idx = i + 1
      const user = idx === 19 ? '请审查第 19 轮改动' : idx === 20 ? '好，就这样做' : `历史问题 ${idx}`
      const ai =
        idx === 19
          ? '第 19 轮审查完成，核心调度逻辑正常。'
          : idx === 20
            ? '已彻底切换为极简异步执行器，看完告诉我那几处不稳定点怎么定夺。'
            : `历史回复 ${idx}`
      const norm = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase()
      return {
        turnIndex: idx,
        userStepIndex: idx * 2,
        assistantStepIndex: idx * 2 + 1,
        userKey: norm(user),
        assistantHead: norm(ai),
        assistantTail: norm(ai),
        stepHeads: [norm(ai)],
        stepTails: [norm(ai)],
      }
    })

    runtime.setTransport(async (action, params = {}) => {
      if (action === 'getConversationTurnsMeta') {
        return {
          ok: true,
          data: { conversationId: 'conv-long', totalTurns: 20, turns: turnsMeta },
          state,
        }
      }
      if (action === 'forkAtTurn') {
        forkCalls.push(params)
        return {
          ok: true,
          data: { conversationId: 'conv-long-b1', title: '当前情况查看 · 分支 1', parentId: 'conv-long', forkTurnIndex: 20 },
          state,
        }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)
    await new Promise((r) => setTimeout(r, 90))

    const forkBtns = doc.querySelectorAll('.atk-turn-fork-btn')
    expect(forkBtns).toHaveLength(2)
    expect(forkBtns[0].getAttribute('data-atk-turn')).toBe('19')
    expect(forkBtns[1].getAttribute('data-atk-turn')).toBe('20')

    ;(forkBtns[1] as HTMLButtonElement).click()
    await new Promise((r) => setTimeout(r, 20))
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0].turnIndex).toBe(20)
    expect(String(forkCalls[0].responseTailHint || '')).toContain('那几处不稳定点怎么定夺')
    expect(String(forkCalls[0].userHint || '')).toContain('好，就这样做')
  })

  it('lazy-loads inherited branch history progressively on scroll-up and supports load-all', async () => {
    const happyWin = new Window({ url: 'http://localhost:3000/c/conv-lazy-hist' })
    activeWindows.push(happyWin)
    const win = happyWin as unknown as globalThis.Window
    const doc = happyWin.document as unknown as Document

    doc.body.innerHTML = `
      <div id="app">
        <aside>
          <div data-testid="conversation-list-sidebar">
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-parent" data-selected="false">
              <span class="truncate">长上下文父会话</span>
            </div>
            <div data-testid="conversation-row-sidebar" data-cascade-id="conv-lazy-hist" data-selected="true">
              <span class="truncate">长上下文父会话 · 分支 1</span>
            </div>
          </div>
        </aside>
        <main>
          <div data-testid="conversation-view" data-cascade-id="conv-lazy-hist">
            <div data-testid="autoscroll-viewport" id="vp">
              <div class="mx-auto w-full">
                <div class="relative flex flex-col"></div>
              </div>
            </div>
            <div data-testid="agent-input-box"></div>
          </div>
        </main>
      </div>
    `

    const runtime = mountThreadKitRuntime(doc, win)
    const state: ClientStateSnapshot = {
      lineage: {
        'conv-lazy-hist': { childId: 'conv-lazy-hist', parentId: 'conv-parent', forkTurnIndex: 12, createdAt: 10 },
      },
      detachedIds: [],
      collapsedIds: [],
      bookmarks: {},
      settings: { ...DEFAULT_SETTINGS, language: 'zh-CN' },
    }
    const turns = Array.from({ length: 12 }, (_, i) => ({
      sourceConversationId: 'conv-parent',
      sourceTitle: '长上下文父会话',
      turnIndex: i + 1,
      userText: `第 ${i + 1} 轮提问`,
      assistantText: `第 ${i + 1} 轮完整回复`,
      toolNames: [],
    }))

    runtime.setTransport(async (action) => {
      if (action === 'getInheritedHistory') {
        return {
          ok: true,
          data: {
            conversationId: 'conv-lazy-hist',
            parentId: 'conv-parent',
            parentTitle: '长上下文父会话',
            forkTurnIndex: 12,
            hydrated: false,
            turns,
          },
          state,
        }
      }
      return { ok: true, state }
    })

    runtime.applyState(state)
    await new Promise((r) => setTimeout(r, 90))

    // Initially renders only the latest 4 turns (#9..#12) with 8 earlier turns lazily gated
    expect(doc.querySelectorAll('.atk-hist-turn')).toHaveLength(4)
    expect(doc.querySelectorAll('.atk-hist-user-bubble')[0]?.textContent).toBe('第 9 轮提问')
    expect(doc.querySelectorAll('.atk-hist-user-bubble')[3]?.textContent).toBe('第 12 轮提问')
    expect(doc.querySelector('.atk-hist-load-more')?.getAttribute('data-atk-remaining')).toBe('8')

    // Scrolling up (wheel deltaY < 0 near top) automatically loads the next batch of 6 turns (#3..#12)
    const vp = doc.getElementById('vp')!
    vp.scrollTop = 0
    const wheelEvt = new happyWin.Event('wheel') as unknown as WheelEvent
    Object.defineProperty(wheelEvt, 'deltaY', { value: -120 })
    vp.dispatchEvent(wheelEvt)

    expect(doc.querySelectorAll('.atk-hist-turn')).toHaveLength(10)
    expect(doc.querySelectorAll('.atk-hist-user-bubble')[0]?.textContent).toBe('第 3 轮提问')
    expect(doc.querySelector('.atk-hist-load-more')?.getAttribute('data-atk-remaining')).toBe('2')

    // Clicking "全部加载" loads all remaining turns down to #1 and removes the load-more bar
    ;(doc.querySelector('.atk-hist-load-all-btn') as HTMLButtonElement).click()
    expect(doc.querySelectorAll('.atk-hist-turn')).toHaveLength(12)
    expect(doc.querySelectorAll('.atk-hist-user-bubble')[0]?.textContent).toBe('第 1 轮提问')
    expect(doc.querySelector('.atk-hist-load-more')).toBeNull()
  })
})
