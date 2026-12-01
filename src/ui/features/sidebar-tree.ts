import { buildConversationForest, collectDescendantIds } from '../../core/lineage-tree.ts'
import type { ForestResult, TreeNode } from '../../core/types.ts'
import type { PopoverAnchor } from '../components/popover.ts'
import { getRowConversationId, isOwnedElement, markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import {
  findDirectChildByClass,
  HOST_SELECTORS,
  isHtmlElement,
  queryAll,
} from '../selectors.ts'
import type { FeatureModule, UiContext } from './types.ts'

const HIDE_STYLE_ID = 'atk-hide-attached-children-css'
const CHEVRON_CLASS = 'atk-tree-chevron'
const LEAD_CLASS = 'atk-tree-lead'
const META_CLASS = 'atk-tree-parent-meta'
const PARENT_ROW_CLASS = 'atk-tree-parent-row'
const PARENT_HOVER_CLASS = 'atk-tree-parent-hover-actions'
const CHILDREN_CLASS = 'atk-tree-children'
const TOOLBAR_CLASS = 'atk-tree-toolbar'
const HEADER_HOST_ATTR = 'data-atk-header-host'
const ROOT_CHILDREN_ATTR = 'data-atk-root-children'
const HIDDEN_CHILD_ATTR = 'data-atk-hidden-child'

const HEADER_HOST_SELECTOR =
  '.sec-title, [data-testid="pinned-section-header"], [data-testid="section-header"], [data-testid="coordinator-section-header"]'

const NON_ROW_WRAPPER_SELECTOR =
  '[data-testid="conversation-list-sidebar"], [data-sidebar-section-drop-id], [data-sidebar-section-id], [role="list"]'

const SECTION_HEADER_INSIDE_SELECTOR =
  '[data-testid="section-header"], [data-testid="project-header"], [data-testid="pinned-section-header"], [data-testid="coordinator-section-header"]'

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
}

function stopHostBubble(el: HTMLElement): void {
  for (const evtType of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'click', 'dblclick', 'auxclick']) {
    el.addEventListener(evtType, (evt) => {
      evt.stopPropagation()
    })
  }
  el.addEventListener('contextmenu', (evt) => {
    evt.preventDefault()
    evt.stopPropagation()
    evt.stopImmediatePropagation()
  })
}

function isVirtualizedPositionedElement(el: HTMLElement): boolean {
  if (el.hasAttribute('data-index')) return true
  const pos = el.style?.position || ''
  if (pos === 'absolute' || pos === 'fixed') return true
  const tf = el.style?.transform || ''
  return /translate(?:3d|Y)\s*\(/i.test(tf)
}

/**
 * 向上脱出单行包装层（如宿主 ContextMenu.Trigger），使子分支容器不被包裹在父行的右键触发器内部；
 * 同时绝不越过虚拟列表绝对定位槽位或分组容器，避免破坏原生排版与滚动定位。
 */
function resolveRowMountAnchor(row: HTMLElement, listEl: HTMLElement): HTMLElement {
  let anchor: HTMLElement = row
  while (anchor.parentElement && anchor.parentElement !== listEl) {
    if (isVirtualizedPositionedElement(anchor)) break
    const parent = anchor.parentElement
    if (!isHtmlElement(parent)) break
    if (parent.matches(NON_ROW_WRAPPER_SELECTOR)) break
    if (isVirtualizedPositionedElement(parent)) break
    if (parent.querySelector(SECTION_HEADER_INSIDE_SELECTOR)) break
    const nativeRowsInParent = queryAll(parent, HOST_SELECTORS.sidebarRow).filter(
      (el) => !isOwnedElement(el),
    )
    if (nativeRowsInParent.length !== 1) break
    anchor = parent
  }
  return anchor
}

function isProjectsHeader(el: Element): boolean {
  const title = (el.getAttribute('data-title') || el.textContent || '').trim().toLowerCase()
  if (!title) return false
  return /^(?:projects?|项目|项目列表|workspaces?|工作区)$/.test(title)
}

function isConversationsHeader(el: Element): boolean {
  if (el.classList.contains('sec-title')) return true
  const tid = el.getAttribute('data-testid') || ''
  if (tid === 'pinned-section-header' || tid === 'coordinator-section-header') return true
  const title = (el.getAttribute('data-title') || el.textContent || '').trim().toLowerCase()
  return /(?:conversation|thread|chat|recent|会话|对话|最近)/i.test(title)
}

function findConversationHeaderHost(firstList: Element): HTMLElement | null {
  const prevEl = firstList.previousElementSibling
  if (prevEl && isHtmlElement(prevEl) && prevEl.matches(HEADER_HOST_SELECTOR) && !isProjectsHeader(prevEl)) {
    return prevEl
  }
  const innerHeaders = Array.from(firstList.querySelectorAll(HEADER_HOST_SELECTOR)).filter(
    (el): el is HTMLElement => isHtmlElement(el) && !isOwnedElement(el) && !isProjectsHeader(el),
  )
  const preferred = innerHeaders.find((el) => isConversationsHeader(el))
  return preferred ?? innerHeaders[0] ?? null
}

function syncHideStyle(doc: Document, hiddenIds: ReadonlySet<string>): void {
  const head = doc.head || doc.documentElement
  if (!head) return
  const sorted = [...hiddenIds].sort()
  let styleEl = doc.getElementById(HIDE_STYLE_ID)
  if (sorted.length === 0) {
    styleEl?.remove()
    return
  }

  const selectors: string[] = []
  for (const id of sorted) {
    const esc = cssEscape(id)
    selectors.push(
      `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-cascade-id="${esc}"]:not([data-agy-thread-kit="1"])`,
      `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-conv-id="${esc}"]:not([data-agy-thread-kit="1"])`,
      `[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-conversation-id="${esc}"]:not([data-agy-thread-kit="1"])`,
    )
  }
  const cssText = `${selectors.join(',\n')}{display:none !important;}`
  if (!styleEl) {
    styleEl = markOwned(doc.createElement('style'))
    styleEl.id = HIDE_STYLE_ID
    head.appendChild(styleEl)
  }
  if (styleEl.textContent !== cssText) {
    styleEl.textContent = cssText
  }
}

async function promptRename(ctx: UiContext, anchorEl: PopoverAnchor, node: TreeNode): Promise<void> {
  const strings = ctx.getStrings()
  const nextTitle = await ctx.popovers.openPrompt({
    anchorEl,
    title: strings.renameTitle,
    placeholder: strings.renamePlaceholder,
    initialValue: node.conversation.title,
    confirmLabel: strings.confirm,
    cancelLabel: strings.cancel,
  })
  if (!nextTitle || nextTitle === node.conversation.title) return
  const res = await ctx.rpc.call('renameConversation', {
    conversationId: node.conversation.id,
    title: nextTitle,
  })
  if (res.state) ctx.applyState(res.state)
  if (!res.ok) {
    ctx.toast.show(strings.renameFailed(res.error || 'Unknown error'), 'error')
  }
}

async function confirmAndArchive(
  ctx: UiContext,
  anchorEl: PopoverAnchor,
  ids: readonly string[],
  isBatchChildren: boolean,
  fallbackParentId?: string | null,
): Promise<void> {
  const uniqueIds = [...new Set(ids.filter(Boolean))]
  if (uniqueIds.length === 0) return
  const strings = ctx.getStrings()
  if (isBatchChildren) {
    const confirmed = await ctx.popovers.openConfirm({
      anchorEl,
      title: strings.archiveConfirmTitle,
      message: strings.archiveConfirmBody(uniqueIds.length),
      confirmLabel: strings.confirm,
      cancelLabel: strings.cancel,
      danger: true,
    })
    if (!confirmed) return
  }
  const activeBefore = ctx.host.getActiveConversationId()
  const res = await ctx.rpc.call<{ processedIds?: string[]; failedIds?: string[] }>('archiveBranches', {
    conversationIds: uniqueIds,
    mode: 'archive',
  })
  if (res.state) ctx.applyState(res.state)
  const processed = Array.isArray(res.data?.processedIds) ? res.data.processedIds : res.ok ? uniqueIds : []
  if (!res.ok || processed.length === 0) {
    ctx.toast.show(strings.archiveFailed(res.error || 'ConversationService unavailable'), 'error')
    return
  }
  ctx.toast.show(strings.archivedToast(processed.length), 'success')
  if (fallbackParentId && activeBefore && processed.includes(activeBefore) && fallbackParentId !== activeBefore) {
    ctx.host.navigateToConversation(fallbackParentId)
  }
}

async function confirmAndDeleteBranch(
  ctx: UiContext,
  anchorEl: PopoverAnchor,
  node: TreeNode,
): Promise<void> {
  const cid = node.conversation.id
  const strings = ctx.getStrings()
  const confirmed = await ctx.popovers.openConfirm({
    anchorEl,
    title: strings.deleteConfirmTitle,
    message: strings.deleteConfirmBody(node.conversation.title, node.children.length),
    confirmLabel: strings.deleteBranch,
    cancelLabel: strings.cancel,
    danger: true,
  })
  if (!confirmed) return

  const activeBefore = ctx.host.getActiveConversationId()
  // 严格只删除当前子分支本身，绝不级联删除父会话或其他兄弟/子分支
  const res = await ctx.rpc.call<{ processedIds?: string[]; failedIds?: string[] }>('archiveBranches', {
    conversationIds: [cid],
    mode: 'delete',
  })
  if (res.state) ctx.applyState(res.state)
  const processed = Array.isArray(res.data?.processedIds) ? res.data.processedIds : res.ok ? [cid] : []
  if (!res.ok || !processed.includes(cid)) {
    ctx.toast.show(strings.deleteFailed(res.error || 'ConversationService unavailable'), 'error')
    return
  }
  ctx.toast.show(strings.deletedToast(node.conversation.title), 'success')
  if (activeBefore === cid && node.parentId) {
    ctx.host.navigateToConversation(node.parentId)
  }
}

function openBranchMenu(ctx: UiContext, anchor: PopoverAnchor, node: TreeNode): void {
  const strings = ctx.getStrings()
  const cid = node.conversation.id
  ctx.popovers.openMenu(anchor, [
    {
      id: 'rename',
      label: strings.rename,
      onSelect: () => {
        void promptRename(ctx, anchor, node)
      },
    },
    {
      id: 'detach',
      label: strings.detach,
      onSelect: async () => {
        const res = await ctx.rpc.call('detachBranch', { conversationId: cid })
        if (res.state) ctx.applyState(res.state)
        if (res.ok) ctx.toast.show(strings.detachedToast, 'info')
      },
    },
    {
      id: 'archive',
      label: strings.archiveBranch,
      onSelect: () => {
        void confirmAndArchive(ctx, anchor, [cid], false, node.parentId)
      },
    },
    {
      id: 'delete',
      label: strings.deleteBranch,
      danger: true,
      separatorBefore: true,
      onSelect: () => {
        void confirmAndDeleteBranch(ctx, anchor, node)
      },
    },
  ])
}

function buildBranchRowElement(
  ctx: UiContext,
  node: TreeNode,
  activeId: string,
  forest: ForestResult,
): HTMLElement {
  const strings = ctx.getStrings()
  const cid = node.conversation.id
  const hasChildren = node.children.length > 0

  const wrapper = markOwned(ctx.doc.createElement('div'))
  wrapper.className = 'atk-tree-branch-item'
  wrapper.setAttribute('data-atk-branch-id', cid)

  const row = markOwned(ctx.doc.createElement('div'))
  row.className = 'atk-tree-row'
  row.setAttribute('role', 'button')
  row.setAttribute('tabindex', '0')
  row.setAttribute('data-selected', String(cid === activeId))
  row.setAttribute('data-atk-tree-id', cid)

  // 统一 16px 前导槽位：有子分支放折叠箭头，叶子分支放微缩分叉图标，保证兄弟节点标题绝对对齐
  const lead = ctx.doc.createElement('span')
  lead.className = LEAD_CLASS
  if (hasChildren) {
    const chev = markOwned(ctx.doc.createElement('button'))
    chev.type = 'button'
    chev.className = CHEVRON_CLASS
    chev.setAttribute('data-collapsed', String(node.collapsed))
    chev.setAttribute('aria-expanded', String(!node.collapsed))
    chev.appendChild(createIcon(ctx.doc, 'chevronRight', 12))
    chev.addEventListener('pointerdown', (evt) => evt.stopPropagation())
    chev.addEventListener('mousedown', (evt) => evt.stopPropagation())
    chev.addEventListener('click', async (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
      const res = await ctx.rpc.call('toggleCollapse', { conversationId: cid })
      if (res.state) ctx.applyState(res.state)
    })
    lead.appendChild(chev)
  } else {
    const leafIcon = createIcon(ctx.doc, 'fork', 11)
    leafIcon.classList.add('atk-tree-leaf-icon')
    lead.appendChild(leafIcon)
  }
  row.appendChild(lead)

  const titleEl = ctx.doc.createElement('span')
  titleEl.className = 'atk-tree-row-title'
  titleEl.textContent = node.conversation.title
  titleEl.title = node.conversation.title
  row.appendChild(titleEl)

  // 右侧元信息容器：默认展示轮次胶囊、运行脉冲点与折叠分支数；行悬停时与操作菜单平滑交叉淡入，不挤压标题
  const metaWrap = ctx.doc.createElement('div')
  metaWrap.className = 'atk-tree-row-meta'

  if (node.forkTurnIndex) {
    const turnTag = ctx.doc.createElement('span')
    turnTag.className = 'atk-tree-turn-tag'
    turnTag.textContent = `#${node.forkTurnIndex}`
    metaWrap.appendChild(turnTag)
  }

  if (node.conversation.running || (node.collapsed && node.hasRunningDescendant)) {
    const dot = ctx.doc.createElement('span')
    dot.className = 'atk-running-dot'
    if (node.collapsed && node.hasRunningDescendant) {
      dot.title = strings.runningDescendantTitle
    }
    metaWrap.appendChild(dot)
  }

  if (hasChildren && node.collapsed) {
    const badge = ctx.doc.createElement('span')
    badge.className = 'atk-branch-badge'
    badge.title = strings.branchCountTitle(node.descendantCount)
    badge.textContent = `⑂ ${node.descendantCount}`
    metaWrap.appendChild(badge)
  }

  if (metaWrap.children.length > 0) {
    row.appendChild(metaWrap)
  }

  // 悬停轻操作菜单按钮（重命名 / 脱离 / 归档 / 删除）
  const actions = ctx.doc.createElement('div')
  actions.className = 'atk-tree-row-actions'

  const moreBtn = markOwned(ctx.doc.createElement('button'))
  moreBtn.type = 'button'
  moreBtn.className = 'atk-tree-icon-btn'
  moreBtn.setAttribute('aria-label', strings.moreActions)
  moreBtn.setAttribute('data-atk-tip', strings.moreActions)
  moreBtn.appendChild(createIcon(ctx.doc, 'more', 13))
  moreBtn.addEventListener('pointerdown', (evt) => evt.stopPropagation())
  moreBtn.addEventListener('mousedown', (evt) => evt.stopPropagation())
  moreBtn.addEventListener('click', (evt) => {
    evt.preventDefault()
    evt.stopPropagation()
    openBranchMenu(ctx, moreBtn, node)
  })
  actions.appendChild(moreBtn)
  row.appendChild(actions)

  row.addEventListener('click', (evt) => {
    evt.stopPropagation()
    ctx.host.navigateToConversation(cid)
  })
  row.addEventListener('contextmenu', (evt) => {
    evt.preventDefault()
    evt.stopPropagation()
    evt.stopImmediatePropagation()
    const me = evt as MouseEvent
    const anchor: PopoverAnchor =
      typeof me.clientX === 'number' &&
      typeof me.clientY === 'number' &&
      (me.clientX !== 0 || me.clientY !== 0)
        ? { x: me.clientX, y: me.clientY }
        : row
    openBranchMenu(ctx, anchor, node)
  })
  row.addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter' || evt.key === ' ') {
      evt.preventDefault()
      evt.stopPropagation()
      ctx.host.navigateToConversation(cid)
    }
  })

  wrapper.appendChild(row)

  if (hasChildren) {
    const childBox = markOwned(ctx.doc.createElement('div'))
    childBox.className = CHILDREN_CLASS
    childBox.setAttribute('data-atk-depth', String(node.visualDepth))
    childBox.setAttribute('data-collapsed', String(node.collapsed))
    const inner = ctx.doc.createElement('div')
    inner.className = 'atk-tree-children-inner'
    for (const child of node.children) {
      inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest))
    }
    childBox.appendChild(inner)
    wrapper.appendChild(childBox)
  }

  return wrapper
}

function buildTreeSignature(
  node: TreeNode,
  activeId: string,
  bulkEnabled: boolean,
  localeTag: string,
): string {
  const parts: string[] = [
    node.conversation.id,
    node.conversation.title,
    String(node.forkTurnIndex ?? ''),
    String(node.visualDepth),
    String(node.collapsed),
    String(node.conversation.running ? 1 : 0),
    String(node.hasRunningDescendant ? 1 : 0),
    String(node.conversation.id === activeId ? 1 : 0),
    String(bulkEnabled ? 1 : 0),
    localeTag,
  ]
  for (const ch of node.children) {
    parts.push(buildTreeSignature(ch, activeId, bulkEnabled, localeTag))
  }
  return parts.join('\x1f')
}

function attachChevronAndMetaToNativeRow(
  ctx: UiContext,
  nativeRow: HTMLElement,
  node: TreeNode,
  bulkEnabled: boolean,
): void {
  const strings = ctx.getStrings()
  const cid = node.conversation.id
  nativeRow.classList.add(PARENT_ROW_CLASS)

  let lead = findDirectChildByClass(nativeRow, LEAD_CLASS)
  if (!lead) {
    lead = markOwned(ctx.doc.createElement('span'))
    lead.className = LEAD_CLASS
    const chev = markOwned(ctx.doc.createElement('button'))
    chev.type = 'button'
    chev.className = CHEVRON_CLASS
    chev.appendChild(createIcon(ctx.doc, 'chevronRight', 12))
    chev.addEventListener('pointerdown', (evt) => evt.stopPropagation())
    chev.addEventListener('mousedown', (evt) => evt.stopPropagation())
    chev.addEventListener('contextmenu', (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
    })
    chev.addEventListener('click', async (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
      const targetId = chev.getAttribute('data-atk-parent-id') || ''
      if (!targetId) return
      const res = await ctx.rpc.call('toggleCollapse', { conversationId: targetId })
      if (res.state) ctx.applyState(res.state)
    })
    lead.appendChild(chev)
    nativeRow.prepend(lead)
  }
  const chev = findDirectChildByClass(lead, CHEVRON_CLASS)
  if (chev) {
    chev.setAttribute('data-atk-parent-id', cid)
    chev.setAttribute('data-collapsed', String(node.collapsed))
    chev.setAttribute('aria-expanded', String(!node.collapsed))
  }

  let meta = findDirectChildByClass(nativeRow, META_CLASS)
  const needBadge = node.collapsed
  const needRunningDot = node.collapsed && node.hasRunningDescendant
  if (!needBadge && !needRunningDot && !bulkEnabled) {
    meta?.remove()
    return
  }

  if (!meta) {
    meta = markOwned(ctx.doc.createElement('span'))
    meta.className = META_CLASS
    nativeRow.appendChild(meta)
  }

  const metaSig = `${cid}:${node.descendantCount}:${needBadge}:${needRunningDot}:${bulkEnabled}:${strings.archiveChildren}`
  if (meta.getAttribute('data-atk-meta-sig') === metaSig) return
  meta.setAttribute('data-atk-meta-sig', metaSig)
  meta.replaceChildren()

  if (needRunningDot) {
    const dot = ctx.doc.createElement('span')
    dot.className = 'atk-running-dot'
    dot.title = strings.runningDescendantTitle
    meta.appendChild(dot)
  }
  if (needBadge) {
    const badge = ctx.doc.createElement('span')
    badge.className = 'atk-branch-badge'
    badge.title = strings.branchCountTitle(node.descendantCount)
    badge.textContent = `⑂ ${node.descendantCount}`
    meta.appendChild(badge)
  }
  if (bulkEnabled) {
    // 仅在父行悬停时渐显归档图标，展开常态保持右侧零干扰
    const hoverWrap = markOwned(ctx.doc.createElement('span'))
    hoverWrap.className = PARENT_HOVER_CLASS
    const bulkBtn = markOwned(ctx.doc.createElement('button'))
    bulkBtn.type = 'button'
    bulkBtn.className = 'atk-tree-icon-btn'
    bulkBtn.setAttribute('data-atk-parent-id', cid)
    bulkBtn.setAttribute('aria-label', strings.archiveChildren)
    bulkBtn.setAttribute('data-atk-tip', strings.archiveChildren)
    bulkBtn.appendChild(createIcon(ctx.doc, 'archive', 12))
    bulkBtn.addEventListener('pointerdown', (evt) => evt.stopPropagation())
    bulkBtn.addEventListener('mousedown', (evt) => evt.stopPropagation())
    bulkBtn.addEventListener('contextmenu', (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
    })
    bulkBtn.addEventListener('click', (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
      const targetPid = bulkBtn.getAttribute('data-atk-parent-id') || ''
      if (!targetPid) return
      const liveConversations = ctx.host.readConversations(ctx.getStrings().untitled)
      const liveState = ctx.getState()
      const liveForest = buildConversationForest(
        liveConversations,
        liveState.lineage,
        liveState.collapsedIds,
        liveState.detachedIds,
      )
      const descendants = collectDescendantIds(liveForest, targetPid).filter((id) => id !== targetPid)
      void confirmAndArchive(ctx, bulkBtn, descendants, true, targetPid)
    })
    hoverWrap.appendChild(bulkBtn)
    meta.appendChild(hoverWrap)
  }
}

function detachNativeParentDecorations(row: HTMLElement): void {
  row.classList.remove(PARENT_ROW_CLASS)
  findDirectChildByClass(row, LEAD_CLASS)?.remove()
  findDirectChildByClass(row, CHEVRON_CLASS)?.remove()
  findDirectChildByClass(row, META_CLASS)?.remove()
}

function createBulkToolbar(ctx: UiContext): HTMLElement {
  const strings = ctx.getStrings()
  const bar = markOwned(ctx.doc.createElement('div'))
  bar.className = TOOLBAR_CLASS

  const makeToolBtn = (
    iconName: 'expandAll' | 'collapseAll',
    tip: string,
    collapsed: boolean,
  ): HTMLButtonElement => {
    const btn = markOwned(ctx.doc.createElement('button'))
    btn.type = 'button'
    btn.className = 'atk-tree-tool-btn'
    btn.setAttribute('data-atk-tip', tip)
    btn.setAttribute('data-atk-tip-pos', 'bottom')
    btn.setAttribute('aria-label', tip)
    btn.appendChild(createIcon(ctx.doc, iconName, 12))
    btn.addEventListener('pointerdown', (evt) => evt.stopPropagation())
    btn.addEventListener('click', async (evt) => {
      evt.preventDefault()
      evt.stopPropagation()
      const curConversations = ctx.host.readConversations(ctx.getStrings().untitled)
      const curForest = buildConversationForest(
        curConversations,
        ctx.getState().lineage,
        ctx.getState().collapsedIds,
        ctx.getState().detachedIds,
      )
      const allParents = Object.values(curForest.byId)
        .filter((n) => n.children.length > 0)
        .map((n) => n.conversation.id)
      const res = await ctx.rpc.call('setCollapseAll', { parentIds: allParents, collapsed })
      if (res.state) ctx.applyState(res.state)
    })
    return btn
  }

  bar.append(
    makeToolBtn('expandAll', strings.expandAll, false),
    makeToolBtn('collapseAll', strings.collapseAll, true),
  )
  return bar
}

export const sidebarTreeFeature: FeatureModule = {
  id: 'sidebarTree',

  sync(ctx: UiContext): void {
    const state = ctx.getState()
    const strings = ctx.getStrings()
    const bulkEnabled = state.settings.features.treeBulkActions
    const activeId = ctx.host.getActiveConversationId()
    const conversations = ctx.host.readConversations(strings.untitled)
    const forest = buildConversationForest(
      conversations,
      state.lineage,
      state.collapsedIds,
      state.detachedIds,
    )

    const parentIds = Object.values(forest.byId)
      .filter((n) => n.children.length > 0)
      .map((n) => n.conversation.id)

    const hiddenDescendantIds = new Set<string>()
    const lists = queryAll(ctx.doc, HOST_SELECTORS.sidebarList)

    for (const listEl of lists) {
      if (!isHtmlElement(listEl)) continue
      const nativeRows = queryAll(listEl, HOST_SELECTORS.sidebarRow).filter(
        (el): el is HTMLElement => isHtmlElement(el) && !isOwnedElement(el),
      )

      const mountedBoxByParentId = new Map<string, HTMLElement>()
      for (const row of nativeRows) {
        const cid = getRowConversationId(row)
        const node = cid ? forest.byId[cid] : undefined
        // 仅在宿主当前根层节点上挂载折叠子树
        if (!node || node.parentId !== null || node.children.length === 0) {
          detachNativeParentDecorations(row)
          continue
        }

        for (const descId of collectDescendantIds(forest, cid)) {
          hiddenDescendantIds.add(descId)
        }

        attachChevronAndMetaToNativeRow(ctx, row, node, bulkEnabled)

        const mountAnchor = resolveRowMountAnchor(row, listEl)
        const sig = buildTreeSignature(node, activeId, bulkEnabled, strings.moreActions)
        const nextSib = mountAnchor.nextElementSibling
        const existingBox =
          isHtmlElement(nextSib) &&
          nextSib.classList.contains(CHILDREN_CLASS) &&
          nextSib.getAttribute('data-atk-parent-id') === cid
            ? nextSib
            : null

        if (existingBox && existingBox.getAttribute('data-atk-sig') === sig) {
          mountedBoxByParentId.set(cid, existingBox)
          continue
        }

        const box = markOwned(ctx.doc.createElement('div'))
        box.className = CHILDREN_CLASS
        box.setAttribute(ROOT_CHILDREN_ATTR, '1')
        box.setAttribute('data-atk-parent-id', cid)
        box.setAttribute('data-atk-depth', '0')
        box.setAttribute('data-atk-sig', sig)
        box.setAttribute('data-collapsed', String(node.collapsed))
        // 彻底隔离树容器内的所有点击/右键事件，绝不冒泡到父会话的宿主行或右键菜单触发器
        stopHostBubble(box)

        const inner = ctx.doc.createElement('div')
        inner.className = 'atk-tree-children-inner'
        for (const child of node.children) {
          inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest))
        }
        box.appendChild(inner)

        if (existingBox) {
          existingBox.replaceWith(box)
        } else {
          mountAnchor.after(box)
        }
        mountedBoxByParentId.set(cid, box)
      }

      // 清理已失去子分支或挂载位置已迁移的旧容器（兼容行节点被包裹在分区/虚拟列表包装层中的真实宿主 DOM）
      for (const orphanBox of listEl.querySelectorAll(`.${CHILDREN_CLASS}[${ROOT_CHILDREN_ATTR}="1"]`)) {
        const pid = orphanBox.getAttribute('data-atk-parent-id') || ''
        if (mountedBoxByParentId.get(pid) !== orphanBox) {
          orphanBox.remove()
        }
      }
    }

    // 仅隐藏父节点已经安全接管的子分支原生扁平行，绝不导致会话丢失；同时折叠其单行包装层以兼容虚拟列表
    syncHideStyle(ctx.doc, hiddenDescendantIds)
    const activeHiddenWrappers = new Set<Element>()
    for (const listEl of lists) {
      if (!isHtmlElement(listEl)) continue
      for (const row of queryAll(listEl, HOST_SELECTORS.sidebarRow)) {
        if (!isHtmlElement(row) || isOwnedElement(row)) continue
        const cid = getRowConversationId(row)
        if (!cid || !hiddenDescendantIds.has(cid)) continue
        const wrapper = resolveRowMountAnchor(row, listEl)
        wrapper.setAttribute(HIDDEN_CHILD_ATTR, '1')
        activeHiddenWrappers.add(wrapper)
      }
    }
    for (const stale of ctx.doc.querySelectorAll(`[${HIDDEN_CHILD_ATTR}="1"]`)) {
      if (!activeHiddenWrappers.has(stale)) {
        stale.removeAttribute(HIDDEN_CHILD_ATTR)
      }
    }

    // Feature 4: 批量展开/收起图标按钮（优先内联嵌在会话分区标题右侧，绝不误挂到 Projects 标题栏）
    const existingToolbar = ctx.doc.querySelector(`.${TOOLBAR_CLASS}`)
    if (!bulkEnabled || parentIds.length === 0 || lists.length === 0) {
      existingToolbar?.remove()
      for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
        h.removeAttribute(HEADER_HOST_ATTR)
      }
      return
    }

    const firstList = lists[0]
    const headerHost = findConversationHeaderHost(firstList)

    if (existingToolbar) {
      if (headerHost && existingToolbar.parentElement !== headerHost) {
        for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
          if (h !== headerHost) h.removeAttribute(HEADER_HOST_ATTR)
        }
        headerHost.setAttribute(HEADER_HOST_ATTR, '1')
        headerHost.appendChild(existingToolbar)
      } else if (!headerHost && existingToolbar.parentElement?.hasAttribute(HEADER_HOST_ATTR)) {
        existingToolbar.parentElement.removeAttribute(HEADER_HOST_ATTR)
        if (firstList.parentElement) firstList.before(existingToolbar)
      }
      const buttons = existingToolbar.querySelectorAll('.atk-tree-tool-btn')
      if (buttons[0]) {
        buttons[0].setAttribute('data-atk-tip', strings.expandAll)
        buttons[0].setAttribute('aria-label', strings.expandAll)
      }
      if (buttons[1]) {
        buttons[1].setAttribute('data-atk-tip', strings.collapseAll)
        buttons[1].setAttribute('aria-label', strings.collapseAll)
      }
      return
    }

    const bar = createBulkToolbar(ctx)
    if (headerHost) {
      headerHost.setAttribute(HEADER_HOST_ATTR, '1')
      headerHost.appendChild(bar)
    } else if (firstList.parentElement) {
      firstList.before(bar)
    }
  },

  unmount(ctx: UiContext): void {
    ctx.doc.getElementById(HIDE_STYLE_ID)?.remove()
    for (const hidden of ctx.doc.querySelectorAll(`[${HIDDEN_CHILD_ATTR}]`)) {
      hidden.removeAttribute(HIDDEN_CHILD_ATTR)
    }
    for (const row of ctx.doc.querySelectorAll(`.${PARENT_ROW_CLASS}`)) {
      row.classList.remove(PARENT_ROW_CLASS)
    }
    for (const h of ctx.doc.querySelectorAll(`[${HEADER_HOST_ATTR}]`)) {
      h.removeAttribute(HEADER_HOST_ATTR)
    }
    for (const el of ctx.doc.querySelectorAll(
      `.${LEAD_CLASS}, .${CHEVRON_CLASS}, .${META_CLASS}, .${CHILDREN_CLASS}, .${TOOLBAR_CLASS}`,
    )) {
      el.remove()
    }
  },
}
