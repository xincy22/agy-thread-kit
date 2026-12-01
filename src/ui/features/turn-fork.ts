import { ensureTurnActionBar, pruneEmptyTurnActionBar } from '../components/slots.ts'
import { markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import {
  findDirectChildByClass,
  findPrimaryConversationView,
  HOST_SELECTORS,
  isAgentResponseStreaming,
  queryAll,
} from '../selectors.ts'
import {
  extractResponseHints,
  resetTurnResolverCache,
  resolveMountedResponseTurns,
} from '../turn-resolver.ts'
import type { FeatureModule, UiContext } from './types.ts'

const FORK_BTN_CLASS = 'atk-turn-fork-btn'
const FORK_TRACK_CLASS = 'atk-fork-track'
const HOVER_ATTR = 'data-atk-fork-hover'

function setBarForkHover(bar: Element, active: boolean): void {
  if (active) {
    bar.setAttribute(HOVER_ATTR, '1')
  } else {
    bar.removeAttribute(HOVER_ATTR)
  }
}

function ensureForkTrack(doc: Document, bar: Element): HTMLElement {
  let track = findDirectChildByClass(bar, FORK_TRACK_CLASS)
  if (!track) {
    track = markOwned(doc.createElement('div'))
    track.className = FORK_TRACK_CLASS
    track.setAttribute('aria-hidden', 'true')

    const pill = doc.createElement('span')
    pill.className = 'atk-fork-track-pill'
    pill.appendChild(createIcon(doc, 'splitElbow', 12))
    const labelEl = doc.createElement('span')
    labelEl.className = 'atk-fork-track-label'
    pill.appendChild(labelEl)

    const line = doc.createElement('span')
    line.className = 'atk-fork-track-line'

    track.append(pill, line)
    bar.prepend(track)
  }
  return track
}

async function performFork(
  ctx: UiContext,
  btn: HTMLButtonElement,
  turnIndex: number,
  hints: { responseHeadHint: string; responseTailHint: string; userHint: string },
  askCustomTitle: boolean,
): Promise<void> {
  const activeId = ctx.host.getActiveConversationId()
  if (!activeId) return

  const strings = ctx.getStrings()
  const convList = ctx.host.readConversations(strings.untitled)
  const current = convList.find((c) => c.id === activeId)

  let customTitle: string | undefined
  if (askCustomTitle) {
    const entered = await ctx.popovers.openPrompt({
      anchorEl: btn,
      title: strings.customForkTitle,
      placeholder: strings.customForkPlaceholder,
      confirmLabel: strings.confirm,
      cancelLabel: strings.cancel,
    })
    if (!entered) return
    customTitle = entered
  }

  btn.disabled = true
  try {
    const res = await ctx.rpc.call<{ conversationId: string; title: string; forkTurnIndex: number }>(
      'forkAtTurn',
      {
        sourceConversationId: activeId,
        turnIndex,
        responseHeadHint: hints.responseHeadHint || undefined,
        responseTailHint: hints.responseTailHint || undefined,
        userHint: hints.userHint || undefined,
        customTitle,
        sourceTitleHint: current?.title,
        projectIdHint: current?.projectId,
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
  } finally {
    btn.disabled = false
  }
}

export const turnForkFeature: FeatureModule = {
  id: 'turnFork',

  sync(ctx: UiContext): void {
    const convView = findPrimaryConversationView(ctx.doc)
    if (!convView) return

    const responses = queryAll(convView, HOST_SELECTORS.agentResponse)
    const resolvedTurns = resolveMountedResponseTurns(ctx, convView, responses)
    const strings = ctx.getStrings()
    const showHoverGuide = ctx.getState().settings.showHoverCutLine

    for (let i = 0; i < responses.length; i++) {
      const responseEl = responses[i]
      const turnIndex = resolvedTurns[i]?.turnIndex ?? i + 1
      const isLast = i === responses.length - 1
      const streaming = isAgentResponseStreaming(responseEl, isLast, convView, ctx.doc)

      const existingBtn = responseEl.querySelector(`.${FORK_BTN_CLASS}`)
      if (streaming) {
        const parentBar = existingBtn?.closest('.atk-turn-bar')
        existingBtn?.remove()
        if (parentBar) {
          findDirectChildByClass(parentBar, FORK_TRACK_CLASS)?.remove()
          setBarForkHover(parentBar, false)
        }
        pruneEmptyTurnActionBar(responseEl)
        continue
      }

      const bar = ensureTurnActionBar(ctx.doc, responseEl)
      const track = ensureForkTrack(ctx.doc, bar)
      let btn = findDirectChildByClass(bar, FORK_BTN_CLASS) as HTMLButtonElement | null
      if (!btn) {
        btn = markOwned(ctx.doc.createElement('button'))
        btn.type = 'button'
        btn.className = `atk-action-btn ${FORK_BTN_CLASS}`

        const icon = createIcon(ctx.doc, 'fork', 13)
        const label = ctx.doc.createElement('span')
        label.className = 'atk-fork-btn-label'
        btn.append(icon, label)

        btn.addEventListener('mouseenter', () => {
          if (ctx.getState().settings.showHoverCutLine) {
            setBarForkHover(bar, true)
          }
        })
        btn.addEventListener('mouseleave', () => setBarForkHover(bar, false))
        btn.addEventListener('focus', () => {
          if (ctx.getState().settings.showHoverCutLine) {
            setBarForkHover(bar, true)
          }
        })
        btn.addEventListener('blur', () => setBarForkHover(bar, false))
        btn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          const t = Number(btn?.getAttribute('data-atk-turn') || '1')
          const liveConv = findPrimaryConversationView(ctx.doc)
          const liveResponses = liveConv ? queryAll(liveConv, HOST_SELECTORS.agentResponse) : []
          const liveRespEl =
            btn?.closest(HOST_SELECTORS.agentResponse.primary) ??
            btn?.closest('.atk-turn-bar')?.parentElement ??
            null
          const liveIdx = liveRespEl ? liveResponses.indexOf(liveRespEl) : -1
          const hints =
            liveConv && liveIdx >= 0
              ? extractResponseHints(liveConv, liveResponses, liveIdx)
              : { responseHeadHint: '', responseTailHint: '', userHint: '' }
          void performFork(ctx, btn!, t, hints, evt.shiftKey)
        })
      }

      // 确保操作栏固定顺序：[左侧分叉预览轨道, Fork 按钮, 其余书签等扩展按钮]
      if (bar.firstElementChild !== track) {
        bar.prepend(track)
      }
      if (track.nextElementSibling !== btn) {
        track.after(btn)
      }

      const trackLabel = track.querySelector('.atk-fork-track-label')
      const wantTrackHint = strings.forkTrackHint(turnIndex)
      if (trackLabel && trackLabel.textContent !== wantTrackHint) {
        trackLabel.textContent = wantTrackHint
      }

      const tip = strings.forkTip(turnIndex)
      btn.setAttribute('data-atk-turn', String(turnIndex))
      btn.setAttribute('data-atk-tip', tip)
      btn.setAttribute('data-atk-tip-kbd', 'Shift')
      btn.setAttribute('data-atk-tip-sub', strings.forkTipSub)
      btn.setAttribute('aria-label', `${tip} (${strings.forkTipSub})`)
      btn.removeAttribute('title')

      const labelSpan = btn.querySelector('.atk-fork-btn-label')
      if (labelSpan && labelSpan.textContent !== strings.forkBtn) {
        labelSpan.textContent = strings.forkBtn
      }
      if (!showHoverGuide) {
        setBarForkHover(bar, false)
      }
    }
  },

  unmount(ctx: UiContext): void {
    for (const bar of ctx.doc.querySelectorAll(`[${HOVER_ATTR}]`)) {
      bar.removeAttribute(HOVER_ATTR)
    }
    for (const track of ctx.doc.querySelectorAll(`.${FORK_TRACK_CLASS}`)) {
      track.remove()
    }
    for (const btn of ctx.doc.querySelectorAll(`.${FORK_BTN_CLASS}`)) {
      const responseEl = btn.closest('.atk-turn-bar')?.parentElement
      btn.remove()
      if (responseEl) pruneEmptyTurnActionBar(responseEl)
    }
    resetTurnResolverCache()
  },
}
