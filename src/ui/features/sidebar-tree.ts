import { buildConversationForest, collectDescendantIds } from '../../core/lineage-tree.ts'
import type { ForestResult, TreeNode } from '../../core/types.ts'
import { getRowConversationId, isOwnedElement, markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import {
  findDirectChildByClass,
  findDirectChildrenByClass,
  HOST_SELECTORS,
  isHtmlElement,
  queryAll,
} from '../selectors.ts'
import type { FeatureModule, UiContext } from './types.ts'

const HIDE_STYLE_ID = 'atk-hide-attached-children-css'
const CHEVRON_CLASS = 'atk-tree-chevron'
const META_CLASS = 'atk-tree-parent-meta'
const CHILDREN_CLASS = 'atk-tree-children'
const TOOLBAR_CLASS = 'atk-tree-toolbar'

function cssEscape(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replace(/["\\]/g, '\\$&')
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

async function promptRename(ctx: UiContext, anchorEl: Element, node: TreeNode): Promise<void> {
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
}

async function confirmAndArchive(
  ctx: UiContext,
  anchorEl: Element,
  ids: readonly string[],
  isBatchChildren: boolean,
): Promise<void> {
  if (ids.length === 0) return
  const strings = ctx.getStrings()
  if (isBatchChildren) {
    const confirmed = await ctx.popovers.openConfirm({
      anchorEl,
      title: strings.archiveConfirmTitle,
      message: strings.archiveConfirmBody(ids.length),
      confirmLabel: strings.confirm,
      cancelLabel: strings.cancel,
      danger: true,
    })
    if (!confirmed) return
  }
  const res = await ctx.rpc.call('archiveBranches', {
    conversationIds: ids,
    mode: 'archive',
  })
  if (res.state) ctx.applyState(res.state)
  if (res.ok) {
    ctx.toast.show(strings.archivedToast(ids.length), 'success')
  }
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
  row.style.paddingLeft = `${10 + node.visualDepth * 14}px`

  // 逐层竖向引导线
  for (let d = 1; d <= node.visualDepth; d++) {
    const guide = ctx.doc.createElement('span')
    guide.className = 'atk-tree-guide'
    guide.style.left = `${4 + (d - 1) * 14}px`
    row.appendChild(guide)
  }

  if (hasChildren) {
    const chev = markOwned(ctx.doc.createElement('button'))
    chev.type = 'button'
    chev.className = CHEVRON_CLASS
    chev.setAttribute('data-collapsed', String(node.collapsed))
    chev.setAttribute('aria-expanded', String(!node.collapsed))
    chev.appendChild(createIcon(ctx.doc, 'chevronRight', 12))
    chev.addEventListener('click', async (evt) => {
      evt.stopPropagation()
      const res = await ctx.rpc.call('toggleCollapse', { conversationId: cid })
      if (res.state) ctx.applyState(res.state)
    })
    row.appendChild(chev)
  }

  const titleEl = ctx.doc.createElement('span')
  titleEl.className = 'atk-tree-row-title'
  titleEl.textContent = node.conversation.title
  titleEl.title = node.conversation.title
  row.appendChild(titleEl)

  if (node.forkTurnIndex) {
    const turnTag = ctx.doc.createElement('span')
    turnTag.className = 'atk-tree-turn-tag'
    turnTag.textContent = `#${node.forkTurnIndex}`
    row.appendChild(turnTag)
  }

  if (node.conversation.running || (node.collapsed && node.hasRunningDescendant)) {
    const dot = ctx.doc.createElement('span')
    dot.className = 'atk-running-dot'
    if (node.collapsed && node.hasRunningDescendant) {
      dot.title = strings.runningDescendantTitle
    }
    row.appendChild(dot)
  }

  if (hasChildren && node.collapsed) {
    const badge = ctx.doc.createElement('span')
    badge.className = 'atk-branch-badge'
    badge.title = strings.branchCountTitle(node.descendantCount)
    badge.textContent = `⑂ ${node.descendantCount}`
    row.appendChild(badge)
  }

  // 悬停轻操作菜单按钮（重命名 / 脱离 / 归档）
  const actions = ctx.doc.createElement('div')
  actions.className = 'atk-tree-row-actions'

  const moreBtn = markOwned(ctx.doc.createElement('button'))
  moreBtn.type = 'button'
  moreBtn.className = 'atk-tree-icon-btn'
  moreBtn.title = strings.rename
  moreBtn.appendChild(createIcon(ctx.doc, 'more', 13))
  moreBtn.addEventListener('click', (evt) => {
    evt.stopPropagation()
    const menuItems = [
      {
        id: 'rename',
        label: strings.rename,
        onSelect: () => {
          void promptRename(ctx, moreBtn, node)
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
        danger: true,
        onSelect: () => {
          const toArchive = [cid, ...collectDescendantIds(forest, cid)]
          void confirmAndArchive(ctx, moreBtn, toArchive, toArchive.length > 1)
        },
      },
    ]
    ctx.popovers.openMenu(moreBtn, menuItems)
  })
  actions.appendChild(moreBtn)
  row.appendChild(actions)

  row.addEventListener('click', () => {
    ctx.host.navigateToConversation(cid)
  })
  row.addEventListener('keydown', (evt) => {
    if (evt.key === 'Enter' || evt.key === ' ') {
      evt.preventDefault()
      ctx.host.navigateToConversation(cid)
    }
  })

  wrapper.appendChild(row)

  if (hasChildren) {
    const childBox = markOwned(ctx.doc.createElement('div'))
    childBox.className = CHILDREN_CLASS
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

function buildTreeSignature(node: TreeNode, activeId: string, bulkEnabled: boolean): string {
  const parts: string[] = [
    node.conversation.id,
    node.conversation.title,
    String(node.collapsed),
    String(node.conversation.running ? 1 : 0),
    String(node.hasRunningDescendant ? 1 : 0),
    String(node.conversation.id === activeId ? 1 : 0),
    String(bulkEnabled ? 1 : 0),
  ]
  for (const ch of node.children) {
    parts.push(buildTreeSignature(ch, activeId, bulkEnabled))
  }
  return parts.join('\x1f')
}

function attachChevronAndMetaToNativeRow(
  ctx: UiContext,
  nativeRow: HTMLElement,
  node: TreeNode,
  forest: ForestResult,
  bulkEnabled: boolean,
): void {
  const strings = ctx.getStrings()
  const cid = node.conversation.id

  let chev = findDirectChildByClass(nativeRow, CHEVRON_CLASS) as HTMLButtonElement | null
  if (!chev) {
    chev = markOwned(ctx.doc.createElement('button'))
    chev.type = 'button'
    chev.className = CHEVRON_CLASS
    chev.appendChild(createIcon(ctx.doc, 'chevronRight', 12))
    chev.addEventListener('click', async (evt) => {
      evt.stopPropagation()
      const res = await ctx.rpc.call('toggleCollapse', { conversationId: cid })
      if (res.state) ctx.applyState(res.state)
    })
    nativeRow.prepend(chev)
  }
  chev.setAttribute('data-collapsed', String(node.collapsed))
  chev.setAttribute('aria-expanded', String(!node.collapsed))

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

  const metaSig = `${node.descendantCount}:${needBadge}:${needRunningDot}:${bulkEnabled}`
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
    const bulkBtn = markOwned(ctx.doc.createElement('button'))
    bulkBtn.type = 'button'
    bulkBtn.className = 'atk-tree-icon-btn'
    bulkBtn.title = strings.archiveChildren
    bulkBtn.appendChild(createIcon(ctx.doc, 'archive', 12))
    bulkBtn.addEventListener('click', (evt) => {
      evt.stopPropagation()
      const descendants = collectDescendantIds(forest, cid)
      void confirmAndArchive(ctx, bulkBtn, descendants, true)
    })
    meta.appendChild(bulkBtn)
  }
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

      const activeParentIdsInList = new Set<string>()
      for (const row of nativeRows) {
        const cid = getRowConversationId(row)
        const node = cid ? forest.byId[cid] : undefined
        // 仅在宿主当前根层节点上挂载折叠子树
        if (!node || node.parentId !== null || node.children.length === 0) {
          findDirectChildByClass(row, CHEVRON_CLASS)?.remove()
          findDirectChildByClass(row, META_CLASS)?.remove()
          continue
        }

        activeParentIdsInList.add(cid)
        for (const descId of collectDescendantIds(forest, cid)) {
          hiddenDescendantIds.add(descId)
        }

        attachChevronAndMetaToNativeRow(ctx, row, node, forest, bulkEnabled)

        const sig = buildTreeSignature(node, activeId, bulkEnabled)
        const nextSib = row.nextElementSibling
        const existingBox =
          isHtmlElement(nextSib) &&
          nextSib.classList.contains(CHILDREN_CLASS) &&
          nextSib.getAttribute('data-atk-parent-id') === cid
            ? nextSib
            : null

        if (existingBox && existingBox.getAttribute('data-atk-sig') === sig) {
          continue
        }

        const box = markOwned(ctx.doc.createElement('div'))
        box.className = CHILDREN_CLASS
        box.setAttribute('data-atk-parent-id', cid)
        box.setAttribute('data-atk-sig', sig)
        box.setAttribute('data-collapsed', String(node.collapsed))

        const inner = ctx.doc.createElement('div')
        inner.className = 'atk-tree-children-inner'
        for (const child of node.children) {
          inner.appendChild(buildBranchRowElement(ctx, child, activeId, forest))
        }
        box.appendChild(inner)

        if (existingBox) {
          existingBox.replaceWith(box)
        } else {
          row.after(box)
        }
      }

      // 清理已失去子分支的旧容器
      for (const orphanBox of findDirectChildrenByClass(listEl, CHILDREN_CLASS)) {
        const pid = orphanBox.getAttribute('data-atk-parent-id') || ''
        if (!activeParentIdsInList.has(pid)) {
          orphanBox.remove()
        }
      }
    }

    // 仅隐藏父节点已经安全接管的子分支原生扁平行，绝不导致会话丢失
    syncHideStyle(ctx.doc, hiddenDescendantIds)

    // Feature 4: 批量展开/收起工具栏（仅当侧栏存在分支树时渲染）
    const existingToolbar = ctx.doc.querySelector(`.${TOOLBAR_CLASS}`)
    if (!bulkEnabled || parentIds.length === 0 || lists.length === 0) {
      existingToolbar?.remove()
      return
    }

    const firstList = lists[0]
    if (!existingToolbar && firstList.parentElement) {
      const bar = markOwned(ctx.doc.createElement('div'))
      bar.className = TOOLBAR_CLASS

      const expandBtn = markOwned(ctx.doc.createElement('button'))
      expandBtn.type = 'button'
      expandBtn.className = 'atk-tree-tool-btn'
      expandBtn.title = strings.expandAll
      expandBtn.append(createIcon(ctx.doc, 'expandAll', 12), ctx.doc.createTextNode(strings.expandAll))
      expandBtn.addEventListener('click', async (evt) => {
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
        const res = await ctx.rpc.call('setCollapseAll', { parentIds: allParents, collapsed: false })
        if (res.state) ctx.applyState(res.state)
      })

      const collapseBtn = markOwned(ctx.doc.createElement('button'))
      collapseBtn.type = 'button'
      collapseBtn.className = 'atk-tree-tool-btn'
      collapseBtn.title = strings.collapseAll
      collapseBtn.append(createIcon(ctx.doc, 'collapseAll', 12), ctx.doc.createTextNode(strings.collapseAll))
      collapseBtn.addEventListener('click', async (evt) => {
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
        const res = await ctx.rpc.call('setCollapseAll', { parentIds: allParents, collapsed: true })
        if (res.state) ctx.applyState(res.state)
      })

      bar.append(expandBtn, collapseBtn)
      firstList.before(bar)
    }
  },

  unmount(ctx: UiContext): void {
    ctx.doc.getElementById(HIDE_STYLE_ID)?.remove()
    for (const el of ctx.doc.querySelectorAll(
      `.${CHEVRON_CLASS}, .${META_CLASS}, .${CHILDREN_CLASS}, .${TOOLBAR_CLASS}`,
    )) {
      el.remove()
    }
  },
}
