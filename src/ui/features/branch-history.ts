import type { InheritedHistoryPayload } from '../../core/types.ts'
import { renderMarkdownToFragment } from '../components/markdown.ts'
import { isOwnedElement, markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import {
  findDirectChildByClass,
  findPrimaryConversationView,
  HOST_SELECTORS,
  isHtmlElement,
  queryAll,
} from '../selectors.ts'
import type { FeatureModule, UiContext } from './types.ts'

const HISTORY_ROOT_CLASS = 'atk-branch-history'
const FALLBACK_SCROLLER_CLASS = 'atk-branch-history-scroller'
const RETRY_COOLDOWN_MS = 5000
const INITIAL_VISIBLE_TURNS = 4
const LOAD_MORE_BATCH = 6
const SCROLL_TOP_TRIGGER_PX = 180
const SCROLL_LOAD_COOLDOWN_MS = 140

interface MountTarget {
  readonly host: HTMLElement
  readonly scrollEl: HTMLElement
  readonly inColumn: boolean
  readonly isFallbackScroller: boolean
}

interface PendingScrollAnchor {
  readonly scrollEl: HTMLElement
  readonly prevHeight: number
  readonly prevTop: number
}

const historyCache = new Map<string, InheritedHistoryPayload | null>()
const inFlightKeys = new Set<string>()
const failedUntil = new Map<string, number>()
const collapsedState = new Map<string, boolean>()
const visibleCountMap = new Map<string, number>()
const autoScrolledIds = new Set<string>()
let lastActiveConvId: string | null = null
let pendingAnchor: PendingScrollAnchor | null = null
let activeScrollCleanup: (() => void) | null = null
let boundScrollTarget: HTMLElement | null = null
let boundScrollConvId: string | null = null
let lastLoadTriggerAt = 0

function detachScrollLoader(): void {
  if (activeScrollCleanup) {
    activeScrollCleanup()
    activeScrollCleanup = null
  }
  boundScrollTarget = null
  boundScrollConvId = null
}

function findRealScrollViewport(convView: HTMLElement): HTMLElement | null {
  const primaryMatches = Array.from(
    convView.querySelectorAll(
      '[data-testid="autoscroll-viewport"], [data-ag-autoscroll="true"], .agy-scroll-viewport, .conv-scroll',
    ),
  )
  for (const el of primaryMatches) {
    if (!isHtmlElement(el) || isOwnedElement(el)) continue
    if (el.closest('[data-testid="agent-input-box"], .atk-top-strip')) continue
    return el
  }

  const fallbackMatches = Array.from(convView.querySelectorAll('.overflow-y-auto'))
  for (const el of fallbackMatches) {
    if (!isHtmlElement(el) || isOwnedElement(el)) continue
    if (el.closest('[data-testid="agent-input-box"], .atk-top-strip, [role="dialog"], [role="menu"]')) {
      continue
    }
    return el
  }
  return null
}

function resolveMountTarget(doc: Document, convView: HTMLElement): MountTarget {
  const vp = findRealScrollViewport(convView)
  if (vp) {
    findDirectChildByClass(convView, FALLBACK_SCROLLER_CLASS)?.remove()

    for (let i = 0; i < vp.children.length; i++) {
      const child = vp.children[i]
      if (!isHtmlElement(child) || isOwnedElement(child)) continue
      if (child.classList.contains('mx-auto')) {
        return {
          host: child,
          scrollEl: vp,
          inColumn: true,
          isFallbackScroller: false,
        }
      }
    }

    return {
      host: vp,
      scrollEl: vp,
      inColumn: vp.classList.contains('conv-scroll'),
      isFallbackScroller: false,
    }
  }

  let scroller = findDirectChildByClass(convView, FALLBACK_SCROLLER_CLASS)
  if (!scroller) {
    scroller = markOwned(doc.createElement('div'))
    scroller.className = FALLBACK_SCROLLER_CLASS
    const topStrip = findDirectChildByClass(convView, 'atk-top-strip')
    if (topStrip) {
      topStrip.after(scroller)
    } else {
      convView.prepend(scroller)
    }
  }
  return {
    host: scroller,
    scrollEl: scroller,
    inColumn: false,
    isFallbackScroller: true,
  }
}

function clearHistoryFromView(convView: Element): void {
  detachScrollLoader()
  for (const el of convView.querySelectorAll(`.${HISTORY_ROOT_CLASS}`)) {
    el.remove()
  }
  for (const scroller of convView.querySelectorAll(`.${FALLBACK_SCROLLER_CLASS}`)) {
    scroller.remove()
  }
}

function copyTextSafe(win: Window, text: string): void {
  try {
    const clip = (win.navigator as Navigator | undefined)?.clipboard
    if (clip && typeof clip.writeText === 'function') {
      void clip.writeText(text).catch(() => {})
    }
  } catch {
    // ignore clipboard restrictions
  }
}

function resolveDisplayParentTitle(
  ctx: UiContext,
  parentId: string,
  fallbackTitle: string,
): string {
  const strings = ctx.getStrings()
  const live = ctx.host.readConversations(strings.untitled).find((c) => c.id === parentId)
  if (live?.title && live.title !== strings.untitled) return live.title
  if (fallbackTitle && fallbackTitle !== 'Untitled') return fallbackTitle
  return strings.untitled
}

function requestLoadMore(
  ctx: UiContext,
  convId: string,
  totalTurns: number,
  scrollEl: HTMLElement,
  loadAll: boolean,
): boolean {
  const current = visibleCountMap.get(convId) ?? Math.min(totalTurns, INITIAL_VISIBLE_TURNS)
  if (current >= totalTurns) return false

  const nextCount = loadAll ? totalTurns : Math.min(totalTurns, current + LOAD_MORE_BATCH)
  if (nextCount <= current) return false

  visibleCountMap.set(convId, nextCount)
  pendingAnchor = {
    scrollEl,
    prevHeight: scrollEl.scrollHeight,
    prevTop: scrollEl.scrollTop,
  }
  // 立即同步渲染以便同帧锚定滚动位置，避免向上加载时画面跳动
  branchHistoryFeature.sync(ctx)
  return true
}

function bindScrollUpLoader(
  ctx: UiContext,
  convId: string,
  totalTurns: number,
  scrollEl: HTMLElement,
  hasMore: boolean,
): void {
  if (!hasMore) {
    if (boundScrollConvId === convId) {
      detachScrollLoader()
    }
    return
  }
  if (boundScrollTarget === scrollEl && boundScrollConvId === convId) return

  detachScrollLoader()
  boundScrollTarget = scrollEl
  boundScrollConvId = convId

  let lastTop = scrollEl.scrollTop
  const tryLoad = (): void => {
    const now = Date.now()
    if (now - lastLoadTriggerAt < SCROLL_LOAD_COOLDOWN_MS) return
    if (collapsedState.get(convId)) return
    lastLoadTriggerAt = now
    requestLoadMore(ctx, convId, totalTurns, scrollEl, false)
  }

  const onScroll = (): void => {
    const curTop = scrollEl.scrollTop
    const scrollingUp = curTop < lastTop
    lastTop = curTop
    if (scrollingUp && curTop <= SCROLL_TOP_TRIGGER_PX) {
      tryLoad()
    }
  }

  const onWheel = (evt: WheelEvent): void => {
    if (evt.deltaY < 0 && scrollEl.scrollTop <= SCROLL_TOP_TRIGGER_PX) {
      tryLoad()
    }
  }

  scrollEl.addEventListener('scroll', onScroll, { passive: true })
  scrollEl.addEventListener('wheel', onWheel, { passive: true })
  activeScrollCleanup = () => {
    scrollEl.removeEventListener('scroll', onScroll)
    scrollEl.removeEventListener('wheel', onWheel)
  }
}

function scheduleInitialBottomScroll(win: Window, scrollEl: HTMLElement): void {
  let userTouched = false
  const cancel = (): void => {
    userTouched = true
    cleanup()
  }
  const cleanup = (): void => {
    scrollEl.removeEventListener('wheel', cancel)
    scrollEl.removeEventListener('pointerdown', cancel)
    scrollEl.removeEventListener('touchstart', cancel)
  }
  scrollEl.addEventListener('wheel', cancel, { passive: true, once: true })
  scrollEl.addEventListener('pointerdown', cancel, { passive: true, once: true })
  scrollEl.addEventListener('touchstart', cancel, { passive: true, once: true })

  const pinOnce = (): void => {
    if (userTouched || !scrollEl.isConnected) return
    if (scrollEl.scrollHeight > scrollEl.clientHeight) {
      scrollEl.scrollTop = scrollEl.scrollHeight
    }
  }

  if (typeof win.requestAnimationFrame === 'function') {
    win.requestAnimationFrame(pinOnce)
  } else {
    setTimeout(pinOnce, 0)
  }
  setTimeout(pinOnce, 90)
  setTimeout(() => {
    pinOnce()
    cleanup()
  }, 220)
}

function buildHistoryDom(
  ctx: UiContext,
  payload: InheritedHistoryPayload,
  visibleCount: number,
  collapsed: boolean,
  effectiveHydrated: boolean,
  mount: MountTarget,
  sig: string,
): HTMLElement {
  const { doc, win } = ctx
  const strings = ctx.getStrings()
  const parentTitle = resolveDisplayParentTitle(ctx, payload.parentId, payload.parentTitle)
  const total = payload.turns.length
  const sliceStart = Math.max(0, total - Math.max(1, visibleCount))
  const visibleTurns = total > 0 ? payload.turns.slice(sliceStart) : []
  const hiddenCount = sliceStart

  const root = markOwned(doc.createElement('section'))
  root.className = HISTORY_ROOT_CLASS
  root.setAttribute('data-atk-sig', sig)
  root.setAttribute('data-atk-in-column', mount.inColumn ? '1' : '0')
  root.setAttribute('data-collapsed', collapsed ? 'true' : 'false')
  root.setAttribute('aria-label', strings.historyBanner(parentTitle, total))

  // 1. 顶部继承来源与折叠控制条
  const header = markOwned(doc.createElement('div'))
  header.className = 'atk-hist-header'

  const headerLeft = doc.createElement('div')
  headerLeft.className = 'atk-hist-header-left'

  const toggleMain = markOwned(doc.createElement('button'))
  toggleMain.type = 'button'
  toggleMain.className = 'atk-hist-toggle-main'
  toggleMain.setAttribute('aria-expanded', String(!collapsed))

  const chevWrap = doc.createElement('span')
  chevWrap.className = 'atk-hist-chevron'
  chevWrap.appendChild(createIcon(doc, 'chevronRight', 13))

  const forkIcon = createIcon(doc, 'fork', 13)
  forkIcon.classList.add('atk-hist-fork-icon')

  const summary = doc.createElement('span')
  summary.className = 'atk-hist-summary'
  summary.textContent = strings.historyBanner(parentTitle, total)

  toggleMain.append(chevWrap, forkIcon, summary)
  toggleMain.addEventListener('click', (evt) => {
    evt.stopPropagation()
    collapsedState.set(payload.conversationId, !collapsed)
    ctx.syncAll()
  })
  headerLeft.appendChild(toggleMain)

  if (!effectiveHydrated) {
    const badge = doc.createElement('span')
    badge.className = 'atk-hist-status-pill'
    badge.textContent = strings.historyPendingHint
    headerLeft.appendChild(badge)
  }

  const headerActions = doc.createElement('div')
  headerActions.className = 'atk-hist-header-actions'

  if (payload.parentId) {
    const sourceBtn = markOwned(doc.createElement('button'))
    sourceBtn.type = 'button'
    sourceBtn.className = 'atk-hist-header-btn'
    sourceBtn.append(
      doc.createTextNode(strings.historyOpenSource),
      createIcon(doc, 'externalLink', 11),
    )
    sourceBtn.title = `${strings.breadcrumbParentPrefix}: ${parentTitle}`
    sourceBtn.addEventListener('click', (evt) => {
      evt.stopPropagation()
      ctx.host.navigateToConversation(payload.parentId)
    })
    headerActions.appendChild(sourceBtn)
  }

  const foldBtn = markOwned(doc.createElement('button'))
  foldBtn.type = 'button'
  foldBtn.className = 'atk-hist-header-btn'
  foldBtn.textContent = collapsed ? strings.historyExpand : strings.historyCollapse
  foldBtn.addEventListener('click', (evt) => {
    evt.stopPropagation()
    collapsedState.set(payload.conversationId, !collapsed)
    ctx.syncAll()
  })
  headerActions.appendChild(foldBtn)

  header.append(headerLeft, headerActions)
  root.appendChild(header)

  // 2. 可平滑折叠且支持向上滚动懒加载的继承对话轮次流
  const body = doc.createElement('div')
  body.className = 'atk-hist-body'
  body.setAttribute('data-collapsed', collapsed ? 'true' : 'false')

  const bodyInner = doc.createElement('div')
  bodyInner.className = 'atk-hist-body-inner'

  if (visibleTurns.length === 0) {
    const emptyEl = doc.createElement('div')
    emptyEl.className = 'atk-hist-empty'
    emptyEl.textContent = strings.historyEmptyNotice
    bodyInner.appendChild(emptyEl)
  } else {
    // 顶部懒加载入口条：向上滚动到顶自动加载下一批，也支持直接点击单批/全部加载
    if (hiddenCount > 0) {
      const loadMoreBar = markOwned(doc.createElement('div'))
      loadMoreBar.className = 'atk-hist-load-more'
      loadMoreBar.setAttribute('data-atk-remaining', String(hiddenCount))

      const moreBtn = markOwned(doc.createElement('button'))
      moreBtn.type = 'button'
      moreBtn.className = 'atk-hist-load-more-btn'
      moreBtn.textContent = `↑ ${strings.historyLoadEarlier}`
      moreBtn.addEventListener('click', (evt) => {
        evt.stopPropagation()
        requestLoadMore(ctx, payload.conversationId, total, mount.scrollEl, false)
      })

      const allBtn = markOwned(doc.createElement('button'))
      allBtn.type = 'button'
      allBtn.className = 'atk-hist-load-all-btn'
      allBtn.textContent = strings.historyLoadAll
      allBtn.addEventListener('click', (evt) => {
        evt.stopPropagation()
        requestLoadMore(ctx, payload.conversationId, total, mount.scrollEl, true)
      })

      loadMoreBar.append(moreBtn, allBtn)
      bodyInner.appendChild(loadMoreBar)
    }

    const sourceIds = new Set(payload.turns.map((t) => t.sourceConversationId).filter(Boolean))
    const hasMultiSegments = sourceIds.size > 1
    let prevSourceId = ''

    const mdOpts = {
      onNavigateConversation: (cid: string) => {
        ctx.host.navigateToConversation(cid)
      },
      onCopyText: (text: string, kind: 'code' | 'path') => {
        copyTextSafe(win, text)
        if (kind === 'path') {
          ctx.toast.show(strings.copiedPathToast, 'info')
        }
      },
      copyLabel: strings.copyCode,
      copiedLabel: strings.copiedCode,
    }

    for (let i = 0; i < visibleTurns.length; i++) {
      const turn = visibleTurns[i]

      if (hasMultiSegments && turn.sourceConversationId && turn.sourceConversationId !== prevSourceId) {
        prevSourceId = turn.sourceConversationId
        const segTitle = resolveDisplayParentTitle(ctx, turn.sourceConversationId, turn.sourceTitle)
        const seg = doc.createElement('div')
        seg.className = 'atk-hist-segment'
        const segBtn = markOwned(doc.createElement('button'))
        segBtn.type = 'button'
        segBtn.className = 'atk-hist-segment-btn'
        segBtn.append(createIcon(doc, 'splitElbow', 11), doc.createTextNode(strings.historySegmentFrom(segTitle)))
        segBtn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          ctx.host.navigateToConversation(turn.sourceConversationId)
        })
        seg.appendChild(segBtn)
        bodyInner.appendChild(seg)
      }

      const turnEl = doc.createElement('article')
      turnEl.className = 'atk-hist-turn'

      if (turn.userText) {
        const userRow = doc.createElement('div')
        userRow.className = 'atk-hist-user-row'

        const bubble = doc.createElement('div')
        bubble.className = 'atk-hist-user-bubble'
        bubble.textContent = turn.userText

        userRow.appendChild(bubble)
        turnEl.appendChild(userRow)
      }

      if (turn.toolNames.length > 0) {
        const toolsRow = doc.createElement('div')
        toolsRow.className = 'atk-hist-tools'
        const preview =
          turn.toolNames.length > 4
            ? `${turn.toolNames.slice(0, 4).join(', ')} +${turn.toolNames.length - 4}`
            : turn.toolNames.join(', ')
        toolsRow.textContent = strings.historyToolsUsed(turn.toolNames.length, preview)
        toolsRow.title = turn.toolNames.join(', ')
        turnEl.appendChild(toolsRow)
      }

      if (turn.assistantText) {
        const assistantEl = doc.createElement('div')
        assistantEl.className = 'atk-hist-assistant'
        assistantEl.appendChild(renderMarkdownToFragment(doc, turn.assistantText, mdOpts))
        turnEl.appendChild(assistantEl)
      }

      bodyInner.appendChild(turnEl)
    }
  }

  body.appendChild(bodyInner)
  root.appendChild(body)

  // 3. 底部分叉切点分割线（自然衔接下方本分支的新对话）
  const divider = doc.createElement('div')
  divider.className = 'atk-hist-divider'
  const lineL = doc.createElement('span')
  lineL.className = 'atk-hist-divider-line'
  const pill = doc.createElement('span')
  pill.className = 'atk-hist-divider-pill'
  pill.append(
    createIcon(doc, 'splitElbow', 12),
    doc.createTextNode(strings.historyDivider(parentTitle, payload.forkTurnIndex)),
  )
  const lineR = doc.createElement('span')
  lineR.className = 'atk-hist-divider-line'
  divider.append(lineL, pill, lineR)
  root.appendChild(divider)

  return root
}

export const branchHistoryFeature: FeatureModule = {
  id: 'branchHistory',

  sync(ctx: UiContext): void {
    const convView = findPrimaryConversationView(ctx.doc)
    if (!convView) return

    const activeId = ctx.host.getActiveConversationId()
    if (activeId !== lastActiveConvId) {
      if (lastActiveConvId) {
        autoScrolledIds.delete(lastActiveConvId)
      }
      detachScrollLoader()
      pendingAnchor = null
      lastActiveConvId = activeId
    }

    if (!activeId) {
      clearHistoryFromView(convView)
      return
    }

    const state = ctx.getState()
    const edge = state.lineage[activeId]
    if (!edge || state.detachedIds.includes(activeId)) {
      clearHistoryFromView(convView)
      return
    }

    const cacheKey = `${activeId}:${edge.parentId}:${edge.forkTurnIndex}`
    if (!historyCache.has(cacheKey)) {
      const now = Date.now()
      const blockedUntil = failedUntil.get(cacheKey) ?? 0
      if (!inFlightKeys.has(cacheKey) && now >= blockedUntil) {
        inFlightKeys.add(cacheKey)
        void ctx.rpc
          .call<InheritedHistoryPayload | null>('getInheritedHistory', { conversationId: activeId })
          .then((res) => {
            inFlightKeys.delete(cacheKey)
            if (res.ok) {
              failedUntil.delete(cacheKey)
              historyCache.set(cacheKey, res.data ?? null)
              ctx.syncAll()
            } else {
              failedUntil.set(cacheKey, Date.now() + RETRY_COOLDOWN_MS)
            }
          })
          .catch(() => {
            inFlightKeys.delete(cacheKey)
            failedUntil.set(cacheKey, Date.now() + RETRY_COOLDOWN_MS)
          })
      }
      return
    }

    const payload = historyCache.get(cacheKey)
    if (!payload) {
      clearHistoryFromView(convView)
      return
    }

    const mount = resolveMountTarget(ctx.doc, convView)
    const hasNativeTurns =
      queryAll(convView, HOST_SELECTORS.agentResponse).length > 0 ||
      Boolean(convView.querySelector('[data-testid="user-input-step"], [data-testid="user-message-bubble"]'))
    const effectiveHydrated = payload.hydrated || hasNativeTurns
    const collapsed = collapsedState.get(activeId) ?? false
    const total = payload.turns.length
    const visibleCount = Math.min(
      total,
      visibleCountMap.get(activeId) ?? Math.min(total, INITIAL_VISIBLE_TURNS),
    )
    const hasMore = !collapsed && visibleCount < total

    bindScrollUpLoader(ctx, activeId, total, mount.scrollEl, hasMore)

    const strings = ctx.getStrings()
    const parentTitle = resolveDisplayParentTitle(ctx, payload.parentId, payload.parentTitle)

    const sig = [
      cacheKey,
      collapsed ? '1' : '0',
      effectiveHydrated ? '1' : '0',
      mount.inColumn ? '1' : '0',
      String(visibleCount),
      parentTitle,
      strings.historyCollapse,
      String(total),
      payload.turns.map((t) => `${t.turnIndex}:${t.userText.length}:${t.assistantText.length}`).join(','),
    ].join('|')

    const existingAll = Array.from(convView.querySelectorAll(`.${HISTORY_ROOT_CLASS}`))
    const currentEl = findDirectChildByClass(mount.host, HISTORY_ROOT_CLASS)
    for (const el of existingAll) {
      if (el !== currentEl) el.remove()
    }

    if (currentEl && currentEl.getAttribute('data-atk-sig') === sig) {
      if (mount.host.firstElementChild !== currentEl) {
        mount.host.prepend(currentEl)
      }
      return
    }

    const nextEl = buildHistoryDom(ctx, payload, visibleCount, collapsed, effectiveHydrated, mount, sig)
    if (currentEl) {
      currentEl.replaceWith(nextEl)
    } else {
      mount.host.prepend(nextEl)
    }

    // 向上懒加载追加更早轮次后，立即按高度增量补偿 scrollTop 保持当前阅读位置不跳动
    if (pendingAnchor && pendingAnchor.scrollEl === mount.scrollEl) {
      const { prevHeight, prevTop } = pendingAnchor
      pendingAnchor = null
      const delta = mount.scrollEl.scrollHeight - prevHeight
      if (delta > 0) {
        mount.scrollEl.scrollTop = prevTop + delta
      }
      return
    }

    // 首次进入尚未发言的空分支时，滚至继承历史最末轮（紧贴分叉切点与输入框），向上滑动即可平滑加载更早历史
    if (!hasNativeTurns && !collapsed && total > 0 && !autoScrolledIds.has(activeId)) {
      autoScrolledIds.add(activeId)
      scheduleInitialBottomScroll(ctx.win, mount.scrollEl)
    }
  },

  unmount(ctx: UiContext): void {
    detachScrollLoader()
    pendingAnchor = null
    for (const el of ctx.doc.querySelectorAll(`.${HISTORY_ROOT_CLASS}`)) {
      el.remove()
    }
    for (const scroller of ctx.doc.querySelectorAll(`.${FALLBACK_SCROLLER_CLASS}`)) {
      scroller.remove()
    }
    historyCache.clear()
    inFlightKeys.clear()
    failedUntil.clear()
    collapsedState.clear()
    visibleCountMap.clear()
    autoScrolledIds.clear()
    lastActiveConvId = null
  },
}
