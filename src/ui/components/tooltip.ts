import { markOwned } from '../host-bridge.ts'
import { isHtmlElement } from '../selectors.ts'
import { ensurePortal } from './toast.ts'

export interface TooltipController {
  hide: () => void
  prune: () => void
  destroy: () => void
}

const TIP_SELECTOR = '[data-atk-tip]'
const OPEN_DELAY_MS = 150
const WARM_DELAY_MS = 40
const WARM_WINDOW_MS = 260

function findTipAnchor(target: EventTarget | null): HTMLElement | null {
  if (!target || typeof target !== 'object') return null
  const el = target as Element
  if (typeof el.closest !== 'function') return null
  const anchor = el.closest(TIP_SELECTOR)
  if (!isHtmlElement(anchor)) return null
  const tip = anchor.getAttribute('data-atk-tip')
  return tip && tip.trim().length > 0 ? anchor : null
}

function positionTooltip(
  panel: HTMLElement,
  anchorEl: HTMLElement,
  arrowEl: HTMLElement,
  win: Window,
): void {
  const rect = anchorEl.getBoundingClientRect()
  const vw = win.innerWidth || 1280
  const vh = win.innerHeight || 800
  const pw = panel.offsetWidth || 180
  const ph = panel.offsetHeight || 40
  const gap = 8

  if (rect.width === 0 && rect.height === 0) {
    panel.setAttribute('data-side', 'top')
    panel.style.left = '16px'
    panel.style.top = '16px'
    arrowEl.style.left = '24px'
    return
  }

  let side: 'top' | 'bottom' =
    anchorEl.getAttribute('data-atk-tip-pos') === 'bottom' ? 'bottom' : 'top'

  if (side === 'top' && rect.top - ph - gap < 8 && rect.bottom + ph + gap <= vh - 8) {
    side = 'bottom'
  } else if (side === 'bottom' && rect.bottom + ph + gap > vh - 8 && rect.top - ph - gap >= 8) {
    side = 'top'
  }

  const rawTop = side === 'top' ? rect.top - ph - gap : rect.bottom + gap
  const top = Math.min(Math.max(8, rawTop), Math.max(8, vh - ph - 8))

  const centerX = rect.left + rect.width / 2
  const align = anchorEl.getAttribute('data-atk-tip-align')
  const rawLeft = align === 'end' ? rect.right - pw : centerX - pw / 2
  const left = Math.min(Math.max(8, rawLeft), Math.max(8, vw - pw - 8))

  const arrowX = Math.min(Math.max(12, centerX - left), Math.max(12, pw - 12))

  panel.setAttribute('data-side', side)
  panel.style.left = `${Math.round(left)}px`
  panel.style.top = `${Math.round(top)}px`
  arrowEl.style.left = `${Math.round(arrowX)}px`
}

/**
 * 全局委托 Portal 悬浮提示控制器（绝不被滚动容器裁切，支持键帽提示、温热连续悬停与智能上下翻转）。
 */
export function createTooltipController(doc: Document, win: Window): TooltipController {
  let activeEl: HTMLElement | null = null
  let activeAnchor: HTMLElement | null = null
  let pendingAnchor: HTMLElement | null = null
  let showTimer: ReturnType<typeof setTimeout> | null = null
  let lastClosedAt = 0
  let recentPointerDown = false
  let pointerResetTimer: ReturnType<typeof setTimeout> | null = null

  function clearTimer(): void {
    if (showTimer !== null) {
      clearTimeout(showTimer)
      showTimer = null
    }
    pendingAnchor = null
  }

  function hide(): void {
    clearTimer()
    if (activeEl) {
      activeEl.remove()
      activeEl = null
      lastClosedAt = Date.now()
    }
    activeAnchor = null
  }

  function renderFor(anchorEl: HTMLElement): void {
    if (!anchorEl.isConnected) {
      hide()
      return
    }
    const text = anchorEl.getAttribute('data-atk-tip')?.trim()
    if (!text) {
      hide()
      return
    }
    const portal = ensurePortal(doc)
    if (!portal) return

    clearTimer()
    activeEl?.remove()
    activeEl = null

    const panel = markOwned(doc.createElement('div'))
    panel.className = 'atk-tooltip'
    panel.setAttribute('role', 'tooltip')

    const main = doc.createElement('div')
    main.className = 'atk-tooltip-main'
    main.textContent = text
    panel.appendChild(main)

    const kbdText = anchorEl.getAttribute('data-atk-tip-kbd')?.trim()
    const subText = anchorEl.getAttribute('data-atk-tip-sub')?.trim()
    if (kbdText || subText) {
      const hint = doc.createElement('div')
      hint.className = 'atk-tooltip-hint'
      if (kbdText) {
        const kbd = doc.createElement('kbd')
        kbd.className = 'atk-kbd'
        kbd.textContent = kbdText
        hint.appendChild(kbd)
      }
      if (subText) {
        const sub = doc.createElement('span')
        sub.textContent = subText
        hint.appendChild(sub)
      }
      panel.appendChild(hint)
    }

    const arrow = doc.createElement('span')
    arrow.className = 'atk-tooltip-arrow'
    arrow.setAttribute('aria-hidden', 'true')
    panel.appendChild(arrow)

    portal.appendChild(panel)
    positionTooltip(panel, anchorEl, arrow, win)
    activeEl = panel
    activeAnchor = anchorEl
  }

  function scheduleShow(anchorEl: HTMLElement, immediate = false): void {
    if (activeAnchor === anchorEl && activeEl?.isConnected) {
      renderFor(anchorEl)
      return
    }
    clearTimer()
    const warm = Date.now() - lastClosedAt < WARM_WINDOW_MS
    const delay = immediate ? 0 : warm ? WARM_DELAY_MS : OPEN_DELAY_MS
    if (delay === 0) {
      renderFor(anchorEl)
      return
    }
    pendingAnchor = anchorEl
    showTimer = setTimeout(() => {
      showTimer = null
      const target = pendingAnchor
      pendingAnchor = null
      if (target) renderFor(target)
    }, delay)
  }

  const onMouseOver = (evt: Event): void => {
    const anchor = findTipAnchor(evt.target)
    if (!anchor) return
    if (anchor === activeAnchor || anchor === pendingAnchor) return
    scheduleShow(anchor, false)
  }

  const onMouseOut = (evt: Event): void => {
    const anchor = findTipAnchor(evt.target)
    if (!anchor) return
    const related = (evt as MouseEvent).relatedTarget as Node | null
    if (related && anchor.contains(related)) return
    if (pendingAnchor === anchor) {
      clearTimer()
    }
    if (activeAnchor === anchor) {
      hide()
    }
  }

  const onFocusIn = (evt: Event): void => {
    if (recentPointerDown) return
    const anchor = findTipAnchor(evt.target)
    if (!anchor) return
    scheduleShow(anchor, true)
  }

  const onFocusOut = (evt: Event): void => {
    const anchor = findTipAnchor(evt.target)
    if (!anchor) return
    const related = (evt as FocusEvent).relatedTarget as Node | null
    if (related && anchor.contains(related)) return
    if (pendingAnchor === anchor) clearTimer()
    if (activeAnchor === anchor) hide()
  }

  const onPointerDown = (): void => {
    recentPointerDown = true
    if (pointerResetTimer !== null) clearTimeout(pointerResetTimer)
    pointerResetTimer = setTimeout(() => {
      pointerResetTimer = null
      recentPointerDown = false
    }, 300)
    hide()
  }

  const onKeyDown = (evt: Event): void => {
    const ke = evt as KeyboardEvent
    if (ke.key === 'Tab') {
      recentPointerDown = false
    } else if (ke.key === 'Escape') {
      hide()
    }
  }

  const onScrollOrResize = (): void => {
    hide()
  }

  doc.addEventListener('mouseover', onMouseOver, true)
  doc.addEventListener('mouseout', onMouseOut, true)
  doc.addEventListener('focusin', onFocusIn, true)
  doc.addEventListener('focusout', onFocusOut, true)
  doc.addEventListener('pointerdown', onPointerDown, true)
  doc.addEventListener('keydown', onKeyDown, true)
  doc.addEventListener('scroll', onScrollOrResize, true)
  win.addEventListener('blur', onScrollOrResize)
  win.addEventListener('resize', onScrollOrResize)

  function prune(): void {
    if (activeAnchor && !activeAnchor.isConnected) {
      hide()
    } else if (pendingAnchor && !pendingAnchor.isConnected) {
      clearTimer()
    }
  }

  function destroy(): void {
    if (pointerResetTimer !== null) {
      clearTimeout(pointerResetTimer)
      pointerResetTimer = null
    }
    hide()
    doc.removeEventListener('mouseover', onMouseOver, true)
    doc.removeEventListener('mouseout', onMouseOut, true)
    doc.removeEventListener('focusin', onFocusIn, true)
    doc.removeEventListener('focusout', onFocusOut, true)
    doc.removeEventListener('pointerdown', onPointerDown, true)
    doc.removeEventListener('keydown', onKeyDown, true)
    doc.removeEventListener('scroll', onScrollOrResize, true)
    win.removeEventListener('blur', onScrollOrResize)
    win.removeEventListener('resize', onScrollOrResize)
  }

  return { hide, prune, destroy }
}
