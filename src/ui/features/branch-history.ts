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

const BANNER_CLASS = 'atk-branch-banner'

function resolveMountHost(convView: HTMLElement): { host: HTMLElement; inColumn: boolean } {
  const vpMatches = Array.from(
    convView.querySelectorAll(
      '[data-testid="autoscroll-viewport"], [data-ag-autoscroll="true"], .agy-scroll-viewport, .conv-scroll',
    ),
  )
  for (const el of vpMatches) {
    if (!isHtmlElement(el) || isOwnedElement(el)) continue
    if (el.closest('[data-testid="agent-input-box"], .atk-top-strip')) continue
    for (let i = 0; i < el.children.length; i++) {
      const child = el.children[i]
      if (isHtmlElement(child) && !isOwnedElement(child) && child.classList.contains('mx-auto')) {
        return { host: child, inColumn: true }
      }
    }
    return { host: el, inColumn: el.classList.contains('conv-scroll') }
  }
  return { host: convView, inColumn: false }
}

function clearBanner(convView: Element): void {
  for (const el of convView.querySelectorAll(`.${BANNER_CLASS}`)) {
    el.remove()
  }
}

/**
 * 极简空分支引导卡（零手搓聊天流、零山寨 Markdown 与懒加载）：
 * 仅在刚创建的空分支尚未发过消息时展示分叉来源与上下文就绪说明，并提供一键跳回原对话查看完整原生历史；
 * 发出首条消息后自动隐藏，完全交还宿主原生对话渲染与懒加载。
 */
export const branchHistoryFeature: FeatureModule = {
  id: 'branchHistory',

  sync(ctx: UiContext): void {
    const convView = findPrimaryConversationView(ctx.doc)
    if (!convView) return

    const activeId = ctx.host.getActiveConversationId()
    if (!activeId) {
      clearBanner(convView)
      return
    }

    const state = ctx.getState()
    const edge = state.lineage[activeId]
    if (!edge || state.detachedIds.includes(activeId)) {
      clearBanner(convView)
      return
    }

    const hasNativeTurns =
      queryAll(convView, HOST_SELECTORS.agentResponse).length > 0 ||
      Boolean(
        convView.querySelector(
          '[data-testid="user-input-step"], [data-testid="user-message-bubble"], .user-bubble',
        ),
      )

    // 分支已有原生对话轮次时自动退场，零侵入宿主原生消息流与滚动行为
    if (hasNativeTurns) {
      clearBanner(convView)
      return
    }

    const strings = ctx.getStrings()
    const { conversations } = ctx.getConversationsAndForest()
    const parentConv = conversations.find((c) => c.id === edge.parentId)
    const parentTitle = parentConv?.title || strings.untitled
    const hasHydrationTelemetry = Array.isArray(state.pendingHydrationIds) || Array.isArray(state.hydratedIds)
    const isMissingPending =
      hasHydrationTelemetry &&
      !(state.pendingHydrationIds ?? []).includes(activeId) &&
      !(state.hydratedIds ?? []).includes(activeId)
    const descText = isMissingPending ? strings.historyMissingDesc : strings.historyReadyDesc
    const { host, inColumn } = resolveMountHost(convView)
    const sig = `${activeId}|${edge.parentId}|${parentTitle}|${inColumn ? 1 : 0}|${isMissingPending ? 'm' : 'r'}|${strings.historyOpenSource}`

    const existingAll = Array.from(convView.querySelectorAll(`.${BANNER_CLASS}`))
    const current = findDirectChildByClass(host, BANNER_CLASS)
    for (const el of existingAll) {
      if (el !== current) el.remove()
    }

    if (current && current.getAttribute('data-atk-sig') === sig) {
      return
    }

    const card = markOwned(ctx.doc.createElement('section'))
    card.className = BANNER_CLASS
    card.setAttribute('data-atk-sig', sig)
    card.setAttribute('data-atk-in-column', inColumn ? '1' : '0')
    card.setAttribute('aria-label', strings.historyBanner(parentTitle, 0))

    const main = ctx.doc.createElement('div')
    main.className = 'atk-branch-banner-main'

    const iconWrap = ctx.doc.createElement('span')
    iconWrap.className = 'atk-branch-banner-icon'
    iconWrap.appendChild(createIcon(ctx.doc, 'fork', 14))

    const textWrap = ctx.doc.createElement('div')
    textWrap.className = 'atk-branch-banner-text'

    const titleEl = ctx.doc.createElement('div')
    titleEl.className = 'atk-branch-banner-title'
    titleEl.textContent = strings.historyBanner(parentTitle, 0)

    const descEl = ctx.doc.createElement('div')
    descEl.className = 'atk-branch-banner-desc'
    descEl.textContent = descText

    textWrap.append(titleEl, descEl)
    main.append(iconWrap, textWrap)

    const sourceBtn = markOwned(ctx.doc.createElement('button'))
    sourceBtn.type = 'button'
    sourceBtn.className = 'atk-branch-banner-btn'
    sourceBtn.title = `${strings.historyOpenSource}: ${parentTitle}`
    sourceBtn.append(
      ctx.doc.createTextNode(strings.historyOpenSource),
      createIcon(ctx.doc, 'externalLink', 12),
    )
    sourceBtn.addEventListener('click', (evt) => {
      evt.stopPropagation()
      ctx.host.navigateToConversation(edge.parentId)
    })

    card.append(main, sourceBtn)

    if (current) {
      current.replaceWith(card)
    } else if (host === convView) {
      const topStrip = findDirectChildByClass(convView, 'atk-top-strip')
      if (topStrip) topStrip.after(card)
      else convView.prepend(card)
    } else {
      host.prepend(card)
    }
  },

  unmount(ctx: UiContext): void {
    for (const el of ctx.doc.querySelectorAll(`.${BANNER_CLASS}`)) {
      el.remove()
    }
  },
}
