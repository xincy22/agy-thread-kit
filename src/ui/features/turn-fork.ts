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
import type { FeatureModule, UiContext } from './types.ts'

const FORK_BTN_CLASS = 'atk-turn-fork-btn'
const CUT_LINE_CLASS = 'atk-cut-line'

function removeCutLine(responseEl: Element): void {
  responseEl.removeAttribute('data-atk-cut-preview')
}

function ensureCutLine(doc: Document, responseEl: Element, label: string): void {
  let cut = findDirectChildByClass(responseEl, CUT_LINE_CLASS)
  if (!cut) {
    cut = markOwned(doc.createElement('div'))
    cut.className = CUT_LINE_CLASS
    const leftRule = doc.createElement('hr')
    leftRule.className = 'atk-cut-line-rule'
    const badge = doc.createElement('span')
    badge.className = 'atk-cut-line-badge'
    const rightRule = doc.createElement('hr')
    rightRule.className = 'atk-cut-line-rule'
    cut.append(leftRule, badge, rightRule)
    responseEl.appendChild(cut)
  }
  const badgeEl = cut.querySelector('.atk-cut-line-badge')
  if (badgeEl && badgeEl.textContent !== label) {
    badgeEl.textContent = label
  }
}

async function performFork(
  ctx: UiContext,
  btn: HTMLButtonElement,
  turnIndex: number,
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
      ctx.host.navigateToConversation(res.data.conversationId)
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
    const strings = ctx.getStrings()
    const showCut = ctx.getState().settings.showHoverCutLine

    for (let i = 0; i < responses.length; i++) {
      const responseEl = responses[i]
      const turnIndex = i + 1
      const isLast = i === responses.length - 1
      const streaming = isAgentResponseStreaming(responseEl, isLast, convView, ctx.doc)

      const existingBtn = responseEl.querySelector(`.${FORK_BTN_CLASS}`)
      if (streaming) {
        existingBtn?.remove()
        findDirectChildByClass(responseEl, CUT_LINE_CLASS)?.remove()
        removeCutLine(responseEl)
        pruneEmptyTurnActionBar(responseEl)
        continue
      }

      const bar = ensureTurnActionBar(ctx.doc, responseEl)
      let btn = bar.querySelector(`.${FORK_BTN_CLASS}`) as HTMLButtonElement | null
      if (!btn) {
        btn = markOwned(ctx.doc.createElement('button'))
        btn.type = 'button'
        btn.className = `atk-action-btn ${FORK_BTN_CLASS}`

        const icon = createIcon(ctx.doc, 'fork', 13)
        const label = ctx.doc.createElement('span')
        label.className = 'atk-fork-btn-label'
        btn.append(icon, label)

        btn.addEventListener('mouseenter', () => {
          if (!ctx.getState().settings.showHoverCutLine) return
          const t = Number(btn?.getAttribute('data-atk-turn') || '1')
          ensureCutLine(ctx.doc, responseEl, ctx.getStrings().cutLineLabel(t))
          responseEl.setAttribute('data-atk-cut-preview', '1')
        })
        btn.addEventListener('mouseleave', () => removeCutLine(responseEl))
        btn.addEventListener('focus', () => {
          if (!ctx.getState().settings.showHoverCutLine) return
          const t = Number(btn?.getAttribute('data-atk-turn') || '1')
          ensureCutLine(ctx.doc, responseEl, ctx.getStrings().cutLineLabel(t))
          responseEl.setAttribute('data-atk-cut-preview', '1')
        })
        btn.addEventListener('blur', () => removeCutLine(responseEl))
        btn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          const t = Number(btn?.getAttribute('data-atk-turn') || '1')
          void performFork(ctx, btn!, t, evt.shiftKey)
        })

        // 保持 Fork 按钮始终位于操作栏第一位，符合 Codex/Claude Code 阅读习惯
        bar.prepend(btn)
      }

      btn.setAttribute('data-atk-turn', String(turnIndex))
      btn.setAttribute('title', strings.forkTooltip)
      btn.setAttribute('aria-label', `${strings.forkBtn} #${turnIndex}`)
      const labelSpan = btn.querySelector('.atk-fork-btn-label')
      if (labelSpan && labelSpan.textContent !== strings.forkBtn) {
        labelSpan.textContent = strings.forkBtn
      }
      if (!showCut) {
        removeCutLine(responseEl)
      }
    }
  },

  unmount(ctx: UiContext): void {
    for (const cut of ctx.doc.querySelectorAll(`.${CUT_LINE_CLASS}`)) cut.remove()
    for (const el of ctx.doc.querySelectorAll('[data-atk-cut-preview]')) {
      el.removeAttribute('data-atk-cut-preview')
    }
    for (const btn of ctx.doc.querySelectorAll(`.${FORK_BTN_CLASS}`)) {
      const responseEl = btn.closest('.atk-turn-bar')?.parentElement
      btn.remove()
      if (responseEl) pruneEmptyTurnActionBar(responseEl)
    }
  },
}
