import type { TurnBookmark } from '../../core/types.ts'
import {
  ensureTopStrip,
  ensureTurnActionBar,
  pruneEmptyTopStrip,
  pruneEmptyTurnActionBar,
} from '../components/slots.ts'
import { markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import {
  findPrimaryConversationView,
  HOST_SELECTORS,
  isAgentResponseStreaming,
  isHtmlElement,
  queryAll,
  queryOne,
} from '../selectors.ts'
import { resolveMountedResponseTurns } from '../turn-resolver.ts'
import type { FeatureModule, UiContext } from './types.ts'

const BM_BTN_CLASS = 'atk-bookmark-btn'
const BM_PILL_CLASS = 'atk-bookmark-summary-btn'

function extractTurnExcerpt(responseEl: Element): string {
  const textRoot = queryOne(responseEl, HOST_SELECTORS.agentResponseText) ?? responseEl
  return (textRoot.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120)
}

function tryNativeNavigatorJump(doc: Document, convView: HTMLElement, turnIndex: number): boolean {
  const scopes: Array<ParentNode | null> = [convView, convView.parentElement, doc]
  let navDots: Element[] = []
  for (const scope of scopes) {
    if (!scope) continue
    const found = Array.from(scope.querySelectorAll('[data-testid="conversation-navigator-turn"]'))
    if (found.length > 0) {
      navDots = found
      break
    }
  }
  if (navDots.length === 0) return false
  for (const dot of navDots) {
    const rawIdx = dot.getAttribute('data-turn-index') ?? dot.getAttribute('data-index')
    if (rawIdx !== null && Number(rawIdx) === turnIndex - 1 && isHtmlElement(dot)) {
      dot.click()
      return true
    }
    const aria = dot.getAttribute('aria-label') || ''
    const m = /(\d+)\s*(?:of|\/)\s*(\d+)/i.exec(aria)
    if (m && Number(m[1]) === turnIndex && isHtmlElement(dot)) {
      dot.click()
      return true
    }
  }
  return false
}

function scrollToTurn(ctx: UiContext, convView: HTMLElement, turnIndex: number): void {
  const responses = queryAll(convView, HOST_SELECTORS.agentResponse)
  const byResolved = responses.find(
    (el) => Number(el.getAttribute('data-atk-resolved-turn')) === turnIndex,
  )
  const firstResolved = Number(responses[0]?.getAttribute('data-atk-resolved-turn') || '0')
  // 若视口仅懒加载了末尾轮次（firstResolved > 1），绝不用 responses[turnIndex - 1] 错闪无关轮次
  const target =
    byResolved ??
    (firstResolved <= 1 ? responses[turnIndex - 1] : undefined)

  if (isHtmlElement(target)) {
    if (typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
    target.classList.remove('atk-turn-flash')
    void target.offsetWidth
    target.classList.add('atk-turn-flash')
    setTimeout(() => target.classList.remove('atk-turn-flash'), 1400)
    return
  }

  // 目标轮次尚未懒加载挂载到 DOM 时，优先复用宿主原生 conversation-navigator 导航点跳转
  if (tryNativeNavigatorJump(ctx.doc, convView, turnIndex)) {
    return
  }
  ctx.toast.show(ctx.getStrings().bookmarkUnloadedHint, 'info')
}

async function handleBookmarkToggle(
  ctx: UiContext,
  btn: HTMLButtonElement,
  responseEl: Element,
  turnIndex: number,
  askLabel: boolean,
): Promise<void> {
  const activeId = ctx.host.getActiveConversationId()
  if (!activeId) return

  const strings = ctx.getStrings()
  let label: string | undefined
  if (askLabel) {
    const existing = (ctx.getState().bookmarks[activeId] ?? []).find(
      (b) => b.turnIndex === turnIndex,
    )
    const entered = await ctx.popovers.openPrompt({
      anchorEl: btn,
      title: strings.bookmarkCustomTitle,
      placeholder: strings.bookmarkCustomPlaceholder,
      initialValue: existing?.label,
      confirmLabel: strings.confirm,
      cancelLabel: strings.cancel,
    })
    if (!entered) return
    label = entered
  }

  const res = await ctx.rpc.call('toggleBookmark', {
    conversationId: activeId,
    turnIndex,
    label,
    excerpt: extractTurnExcerpt(responseEl),
  })
  if (res.state) ctx.applyState(res.state)
}

function openBookmarksDropdown(
  ctx: UiContext,
  anchorEl: HTMLElement,
  activeId: string,
  bookmarks: readonly TurnBookmark[],
): void {
  const strings = ctx.getStrings()
  ctx.popovers.openCustom(anchorEl, (close) => {
    const wrap = ctx.doc.createElement('div')
    wrap.className = 'atk-bm-list'
    if (bookmarks.length === 0) {
      const empty = ctx.doc.createElement('div')
      empty.className = 'atk-popover-desc'
      empty.textContent = strings.bookmarkEmpty
      wrap.appendChild(empty)
      return wrap
    }

    for (const bm of bookmarks) {
      const row = ctx.doc.createElement('div')
      row.className = 'atk-bm-item'

      const info = ctx.doc.createElement('div')
      info.className = 'atk-bm-info'
      const lbl = ctx.doc.createElement('div')
      lbl.className = 'atk-bm-label'
      lbl.textContent = `#${bm.turnIndex} · ${bm.label}`
      const exc = ctx.doc.createElement('div')
      exc.className = 'atk-bm-excerpt'
      exc.textContent = bm.excerpt || `Turn #${bm.turnIndex}`
      info.append(lbl, exc)

      const actions = ctx.doc.createElement('div')
      actions.className = 'atk-bm-actions'

      const jumpBtn = ctx.doc.createElement('button')
      jumpBtn.type = 'button'
      jumpBtn.className = 'atk-btn'
      jumpBtn.textContent = strings.bookmarkJump
      jumpBtn.addEventListener('click', () => {
        close()
        const liveConvView = findPrimaryConversationView(ctx.doc)
        if (liveConvView) {
          scrollToTurn(ctx, liveConvView, bm.turnIndex)
        }
      })

      const forkBtn = ctx.doc.createElement('button')
      forkBtn.type = 'button'
      forkBtn.className = 'atk-btn atk-btn-primary'
      forkBtn.textContent = strings.bookmarkFork
      forkBtn.addEventListener('click', async () => {
        close()
        const conv = ctx.host.readConversations(strings.untitled).find((c) => c.id === activeId)
        const res = await ctx.rpc.call<{ conversationId: string; title: string; forkTurnIndex: number }>(
          'forkAtTurn',
          {
            sourceConversationId: activeId,
            turnIndex: bm.turnIndex,
            sourceTitleHint: conv?.title,
            projectIdHint: conv?.projectId,
          },
        )
        if (res.state) ctx.applyState(res.state)
        if (!res.ok || !res.data?.conversationId) {
          ctx.toast.show(strings.forkFailed(res.error || 'Unknown error'), 'error')
          return
        }
        ctx.toast.show(strings.forkSuccess(res.data.title, res.data.forkTurnIndex), 'success')
        if (ctx.getState().settings.navigateAfterFork) {
          const targetId = res.data.conversationId
          const navigated = ctx.host.navigateToConversation(targetId)
          if (!navigated) {
            setTimeout(() => {
              if (ctx.host.getActiveConversationId() !== targetId) {
                ctx.host.navigateToConversation(targetId)
              }
            }, 250)
          }
        }
      })

      const removeBtn = ctx.doc.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'atk-btn atk-btn-ghost'
      removeBtn.setAttribute('data-atk-bm-remove', String(bm.turnIndex))
      removeBtn.textContent = strings.bookmarkRemoveBtn
      removeBtn.addEventListener('click', async () => {
        close()
        const res = await ctx.rpc.call('toggleBookmark', {
          conversationId: activeId,
          turnIndex: bm.turnIndex,
        })
        if (res.state) ctx.applyState(res.state)
      })

      actions.append(jumpBtn, forkBtn, removeBtn)
      row.append(info, actions)
      wrap.appendChild(row)
    }
    return wrap
  })
}

export const turnBookmarksFeature: FeatureModule = {
  id: 'turnBookmarks',

  sync(ctx: UiContext): void {
    const convView = findPrimaryConversationView(ctx.doc)
    if (!convView) return

    const activeId = ctx.host.getActiveConversationId()
    const bookmarks = activeId ? (ctx.getState().bookmarks[activeId] ?? []) : []
    const bookmarkedTurns = new Map(bookmarks.map((b) => [b.turnIndex, b]))
    const strings = ctx.getStrings()

    // 1. 每轮 AI 回复末尾书签图标按钮
    const responses = queryAll(convView, HOST_SELECTORS.agentResponse)
    const resolvedTurns = resolveMountedResponseTurns(ctx, convView, responses)
    for (let i = 0; i < responses.length; i++) {
      const responseEl = responses[i]
      const turnIndex = resolvedTurns[i]?.turnIndex ?? i + 1
      const isLast = i === responses.length - 1
      const streaming = isAgentResponseStreaming(responseEl, isLast, convView, ctx.doc)

      const existingBtn = responseEl.querySelector(`.${BM_BTN_CLASS}`)
      if (streaming) {
        existingBtn?.remove()
        pruneEmptyTurnActionBar(responseEl)
        continue
      }

      const bar = ensureTurnActionBar(ctx.doc, responseEl)
      let btn = bar.querySelector(`.${BM_BTN_CLASS}`) as HTMLButtonElement | null
      if (!btn) {
        btn = markOwned(ctx.doc.createElement('button'))
        btn.type = 'button'
        btn.className = `atk-action-btn ${BM_BTN_CLASS}`
        btn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          const t = Number(btn?.getAttribute('data-atk-turn') || '1')
          const liveResponse =
            btn?.closest(HOST_SELECTORS.agentResponse.primary) ??
            btn?.closest('.atk-turn-bar')?.parentElement ??
            responseEl
          void handleBookmarkToggle(ctx, btn!, liveResponse, t, evt.shiftKey)
        })
        bar.appendChild(btn)
      }

      const bm = bookmarkedTurns.get(turnIndex)
      const isSaved = Boolean(bm)
      const tip = `${isSaved && bm ? `${bm.label} · ${strings.bookmarkRemove}` : strings.bookmarkTooltip} (Shift ${strings.bookmarkTipSub})`
      btn.setAttribute('data-atk-turn', String(turnIndex))
      btn.classList.toggle('is-active', isSaved)
      btn.setAttribute('aria-pressed', String(isSaved))
      btn.setAttribute('aria-label', tip)
      btn.title = tip

      const curKind = btn.getAttribute('data-atk-icon')
      const wantKind = isSaved ? 'bookmarkFilled' : 'bookmark'
      if (curKind !== wantKind) {
        btn.replaceChildren(createIcon(ctx.doc, wantKind, 13))
        btn.setAttribute('data-atk-icon', wantKind)
      }
    }

    // 2. 对话顶栏右侧书签汇总快跳入口（仅当本对话存在书签时出现）
    if (bookmarks.length === 0) {
      convView.querySelector(`.${BM_PILL_CLASS}`)?.remove()
      pruneEmptyTopStrip(convView)
      return
    }

    const strip = ensureTopStrip(ctx.doc, convView)
    const rightSlot = strip.querySelector('.atk-top-strip-right')
    if (!rightSlot) return

    let pill = rightSlot.querySelector(`.${BM_PILL_CLASS}`) as HTMLButtonElement | null
    if (!pill) {
      pill = markOwned(ctx.doc.createElement('button'))
      pill.type = 'button'
      pill.className = BM_PILL_CLASS
      pill.append(createIcon(ctx.doc, 'bookmarkFilled', 12), ctx.doc.createElement('span'))
      pill.addEventListener('click', (evt) => {
        evt.stopPropagation()
        const curId = ctx.host.getActiveConversationId()
        const curList = curId ? (ctx.getState().bookmarks[curId] ?? []) : []
        openBookmarksDropdown(ctx, pill!, curId, curList)
      })
      rightSlot.appendChild(pill)
    }

    const labelEl = pill.querySelector('span')
    const wantText = strings.bookmarkPill(bookmarks.length)
    if (labelEl && labelEl.textContent !== wantText) {
      labelEl.textContent = wantText
    }
  },

  unmount(ctx: UiContext): void {
    for (const pill of ctx.doc.querySelectorAll(`.${BM_PILL_CLASS}`)) {
      const convView = pill.closest('.atk-top-strip')?.parentElement
      pill.remove()
      if (convView) pruneEmptyTopStrip(convView)
    }
    for (const btn of ctx.doc.querySelectorAll(`.${BM_BTN_CLASS}`)) {
      const responseEl = btn.closest('.atk-turn-bar')?.parentElement
      btn.remove()
      if (responseEl) pruneEmptyTurnActionBar(responseEl)
    }
  },
}
