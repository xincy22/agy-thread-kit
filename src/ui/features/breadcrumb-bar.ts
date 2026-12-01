import { buildConversationForest, getBranchContext } from '../../core/lineage-tree.ts'
import type { TreeNode } from '../../core/types.ts'
import { ensureTopStrip, pruneEmptyTopStrip } from '../components/slots.ts'
import { markOwned } from '../host-bridge.ts'
import { createIcon } from '../icons.ts'
import { findPrimaryConversationView } from '../selectors.ts'
import type { FeatureModule, UiContext } from './types.ts'

const CRUMB_INNER_CLASS = 'atk-breadcrumb-inner'

function buildBranchPill(
  ctx: UiContext,
  node: TreeNode,
  isCurrent: boolean,
): HTMLButtonElement {
  const pill = markOwned(ctx.doc.createElement('button'))
  pill.type = 'button'
  pill.className = isCurrent ? 'atk-branch-pill is-current' : 'atk-branch-pill'
  pill.title = node.conversation.title

  if (node.conversation.running) {
    const dot = ctx.doc.createElement('span')
    dot.className = 'atk-running-dot'
    pill.appendChild(dot)
  }

  const txt = ctx.doc.createElement('span')
  txt.className = 'atk-branch-pill-text'
  txt.textContent = node.conversation.title
  pill.appendChild(txt)

  if (!isCurrent) {
    pill.addEventListener('click', (evt) => {
      evt.stopPropagation()
      ctx.host.navigateToConversation(node.conversation.id)
    })
  }
  return pill
}

export const breadcrumbBarFeature: FeatureModule = {
  id: 'breadcrumbBar',

  sync(ctx: UiContext): void {
    const convView = findPrimaryConversationView(ctx.doc)
    if (!convView) return

    const activeId = ctx.host.getActiveConversationId()
    if (!activeId) {
      convView.querySelector(`.${CRUMB_INNER_CLASS}`)?.remove()
      pruneEmptyTopStrip(convView)
      return
    }

    const state = ctx.getState()
    const strings = ctx.getStrings()
    const conversations = ctx.host.readConversations(strings.untitled)
    const forest = buildConversationForest(
      conversations,
      state.lineage,
      state.collapsedIds,
      state.detachedIds,
    )
    const branchCtx = getBranchContext(forest, activeId)

    // 普通无分叉对话保持 0 视觉侵入
    if (!branchCtx.hasFamily || !branchCtx.node) {
      convView.querySelector(`.${CRUMB_INNER_CLASS}`)?.remove()
      pruneEmptyTopStrip(convView)
      return
    }

    const strip = ensureTopStrip(ctx.doc, convView)
    const leftSlot = strip.querySelector('.atk-top-strip-left')
    if (!leftSlot) return

    const sigParts = [
      activeId,
      strings.breadcrumbParentPrefix,
      ...branchCtx.ancestors.map((a) => `${a.conversation.id}:${a.conversation.title}`),
      ...branchCtx.siblings.map(
        (s) => `${s.conversation.id}:${s.conversation.title}:${s.conversation.running ? 1 : 0}`,
      ),
      ...branchCtx.children.map(
        (c) => `${c.conversation.id}:${c.conversation.title}:${c.conversation.running ? 1 : 0}`,
      ),
    ]
    const nextSig = sigParts.join('|')
    const existingInner = leftSlot.querySelector(`.${CRUMB_INNER_CLASS}`) as HTMLElement | null
    if (existingInner && existingInner.getAttribute('data-atk-sig') === nextSig) {
      return
    }

    const inner = markOwned(ctx.doc.createElement('div'))
    inner.className = `${CRUMB_INNER_CLASS} atk-crumb-pills`
    inner.setAttribute('data-atk-sig', nextSig)

    if (branchCtx.ancestors.length > 0) {
      for (let i = 0; i < branchCtx.ancestors.length; i++) {
        const anc = branchCtx.ancestors[i]
        const ancBtn = markOwned(ctx.doc.createElement('button'))
        ancBtn.type = 'button'
        ancBtn.className = 'atk-crumb-parent'
        ancBtn.setAttribute('data-atk-crumb-id', anc.conversation.id)
        ancBtn.title = `${strings.breadcrumbParentPrefix}: ${anc.conversation.title}`
        const pText = ctx.doc.createElement('span')
        pText.className = 'atk-crumb-parent-label'
        pText.textContent = anc.conversation.title
        if (i === 0) {
          ancBtn.append(createIcon(ctx.doc, 'arrowUpLeft', 12), pText)
        } else {
          ancBtn.append(pText)
        }
        ancBtn.addEventListener('click', (evt) => {
          evt.stopPropagation()
          ctx.host.navigateToConversation(anc.conversation.id)
        })
        inner.appendChild(ancBtn)

        const sep = ctx.doc.createElement('span')
        sep.className = 'atk-crumb-sep'
        sep.textContent = '/'
        inner.appendChild(sep)
      }

      for (const sib of branchCtx.siblings) {
        inner.appendChild(buildBranchPill(ctx, sib, sib.conversation.id === activeId))
      }

      // 中间层节点同时拥有父与子时，也展示其直属子分支快速入口
      if (branchCtx.children.length > 0) {
        const childSep = ctx.doc.createElement('span')
        childSep.className = 'atk-crumb-sep'
        childSep.textContent = '→'
        inner.appendChild(childSep)
        for (const child of branchCtx.children) {
          inner.appendChild(buildBranchPill(ctx, child, false))
        }
      }
    } else {
      // 当前在根对话：展示自身标记 + 直属子分支快速切换胶囊
      inner.appendChild(buildBranchPill(ctx, branchCtx.node, true))
      const sep = ctx.doc.createElement('span')
      sep.className = 'atk-crumb-sep'
      sep.textContent = '→'
      inner.appendChild(sep)
      for (const child of branchCtx.children) {
        inner.appendChild(buildBranchPill(ctx, child, false))
      }
    }

    leftSlot.replaceChildren(inner)
  },

  unmount(ctx: UiContext): void {
    for (const inner of ctx.doc.querySelectorAll(`.${CRUMB_INNER_CLASS}`)) {
      const convView = inner.closest('.atk-top-strip')?.parentElement
      inner.remove()
      if (convView) pruneEmptyTopStrip(convView)
    }
  },
}
