/**
 * 集中式 Antigravity 宿主 DOM 弹性选择器注册表（兼容 v2.33–v2.36+ 及 obsidian-prism 共存）。
 * 宿主升级改版时只需维护本文件。
 */

export interface SelectorContract {
  readonly id: string
  readonly primary: string
  readonly fallback: string
}

export const HOST_SELECTORS = {
  conversationView: {
    id: 'conversationView',
    primary: '[data-testid="conversation-view"]',
    fallback: '.agy-conversation, [data-testid="chat-panel"], main [data-cascade-id]',
  },
  autoscrollViewport: {
    id: 'autoscrollViewport',
    primary: '[data-testid="autoscroll-viewport"], [data-ag-autoscroll="true"]',
    fallback: '.agy-scroll-viewport, [data-testid="conversation-view"] .overflow-y-auto',
  },
  agentResponse: {
    id: 'agentResponse',
    primary: '[data-testid="agent-response"]',
    fallback: '[data-testid="assistant-message"], .agy-assistant-turn',
  },
  agentResponseText: {
    id: 'agentResponseText',
    primary: '[data-testid="planner-response-text"], [data-markdown-root]',
    fallback: '.prose',
  },
  sidebarList: {
    id: 'sidebarList',
    primary: '[data-testid="conversation-list-sidebar"]',
    fallback: 'aside [role="list"]',
  },
  sidebarRow: {
    id: 'sidebarRow',
    primary: '[data-testid="conversation-row-sidebar"]',
    fallback: 'aside [data-cascade-id], aside [data-conv-id]',
  },
  sidebarRunningSpinner: {
    id: 'sidebarRunningSpinner',
    primary: '[data-testid="status-loading-spinner"], [data-agent-state-dot="true"]',
    fallback: '.ag-prism-part-spinner',
  },
  composerStopButton: {
    id: 'composerStopButton',
    primary:
      '[data-testid="agent-input-box"] [data-testid="input-cancel-button"], [data-testid="agent-input-box"] [data-testid="stop-button"], [data-testid="agent-input-box"] [data-testid="cancel-button"], [data-testid="agent-loading"]',
    fallback:
      '[data-testid="agent-input-box"] button[aria-label*="stop" i], [data-testid="agent-input-box"] button[aria-label*="cancel" i]',
  },
} as const satisfies Record<string, SelectorContract>

const SUB_CONTAINER_SELECTOR =
  'aside, [data-testid="conversation-list-sidebar"], [data-testid="conversation-row-sidebar"], [data-testid="subagent-tab-conversation"], [data-testid="side-question-panel"], [data-testid="side-question-tab-conversation"], .agy-home'

export function isHtmlElement(node: unknown): node is HTMLElement {
  return Boolean(
    node &&
      typeof node === 'object' &&
      (node as Node).nodeType === 1 &&
      typeof (node as HTMLElement).style === 'object',
  )
}

/** 按类名查找直接子元素（避免跨引擎 `:scope >` 兼容性差异）。 */
export function findDirectChildByClass(parent: Element, className: string): HTMLElement | null {
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i]
    if (child.classList.contains(className) && isHtmlElement(child)) {
      return child
    }
  }
  return null
}

/** 收集全部具备指定类名的直接子元素。 */
export function findDirectChildrenByClass(parent: Element, className: string): HTMLElement[] {
  const out: HTMLElement[] = []
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i]
    if (child.classList.contains(className) && isHtmlElement(child)) {
      out.push(child)
    }
  }
  return out
}

export function queryOne(root: ParentNode | null | undefined, contract: SelectorContract): Element | null {
  if (!root || typeof root.querySelector !== 'function') return null
  return root.querySelector(contract.primary) ?? root.querySelector(contract.fallback)
}

export function queryAll(root: ParentNode | null | undefined, contract: SelectorContract): Element[] {
  if (!root || typeof root.querySelectorAll !== 'function') return []
  const primaryList = Array.from(root.querySelectorAll(contract.primary))
  if (primaryList.length > 0) return primaryList
  return Array.from(root.querySelectorAll(contract.fallback))
}

/**
 * 定位主对话流容器（严格排除子代理页签、侧边追问面板与新建对话首页）。
 */
export function findPrimaryConversationView(doc: Document): HTMLElement | null {
  const candidates = queryAll(doc, HOST_SELECTORS.conversationView)
  for (const el of candidates) {
    if (!isHtmlElement(el)) continue
    if (el.hidden || el.style?.display === 'none') continue
    if (el.closest(SUB_CONTAINER_SELECTOR)) continue
    if (el.querySelector('.agy-home')) continue
    return el
  }
  return null
}

/**
 * 判断某轮 AI 回复当前是否正在流式输出（最后一条且输入区存在 Stop 按钮或节点标记了流式状态）。
 */
export function isAgentResponseStreaming(
  responseEl: Element,
  isLastResponse: boolean,
  convView: Element,
  doc: Document,
): boolean {
  if (responseEl.getAttribute('data-streaming') === 'true') return true
  if (!isLastResponse) return false
  if (queryOne(convView, HOST_SELECTORS.composerStopButton)) return true
  // 若主对话容器内已包含输入区，则不再向整页回退，避免被子代理页签的停止按钮误伤
  if (convView.querySelector('[data-testid="agent-input-box"]')) return false
  return Boolean(queryOne(doc, HOST_SELECTORS.composerStopButton))
}
