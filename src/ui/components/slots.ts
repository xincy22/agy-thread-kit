import { markOwned } from '../host-bridge.ts'
import { findDirectChildByClass } from '../selectors.ts'

const TURN_BAR_CLASS = 'atk-turn-bar'
const TOP_STRIP_CLASS = 'atk-top-strip'

/**
 * 在每轮 AI 回复底部获取或创建共享操作栏（支持各功能模块零耦合独立插拔）。
 */
export function ensureTurnActionBar(doc: Document, responseEl: Element): HTMLElement {
  const existing = findDirectChildByClass(responseEl, TURN_BAR_CLASS)
  if (existing) return existing

  const bar = markOwned(doc.createElement('div'))
  bar.className = TURN_BAR_CLASS
  responseEl.appendChild(bar)
  return bar
}

/** 若操作栏里已没有任何功能按钮，自动移除以免留下空占位。 */
export function pruneEmptyTurnActionBar(responseEl: Element): void {
  const bar = findDirectChildByClass(responseEl, TURN_BAR_CLASS)
  if (bar && bar.children.length === 0) {
    bar.remove()
  }
}

/**
 * 在对话视图顶部获取或创建共享顶栏插槽（左侧给分支面包屑，右侧给轮次书签入口）。
 */
export function ensureTopStrip(doc: Document, convView: HTMLElement): HTMLElement {
  const existing = findDirectChildByClass(convView, TOP_STRIP_CLASS)
  if (existing) return existing

  const strip = markOwned(doc.createElement('div'))
  strip.className = TOP_STRIP_CLASS

  const left = markOwned(doc.createElement('div'))
  left.className = 'atk-top-strip-left'

  const right = markOwned(doc.createElement('div'))
  right.className = 'atk-top-strip-right'

  strip.append(left, right)
  convView.prepend(strip)
  return strip
}

export function pruneEmptyTopStrip(convView: Element): void {
  const strip = findDirectChildByClass(convView, TOP_STRIP_CLASS)
  if (!strip) return
  const left = findDirectChildByClass(strip, 'atk-top-strip-left')
  const right = findDirectChildByClass(strip, 'atk-top-strip-right')
  if ((left?.children.length ?? 0) === 0 && (right?.children.length ?? 0) === 0) {
    strip.remove()
  }
}
