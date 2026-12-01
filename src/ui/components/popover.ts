import { markOwned } from '../host-bridge.ts'
import { ensurePortal } from './toast.ts'

export interface AnchorPoint {
  readonly x: number
  readonly y: number
}

export type PopoverAnchor = Element | AnchorPoint

export interface PromptPopoverOptions {
  readonly anchorEl: PopoverAnchor
  readonly title: string
  readonly placeholder: string
  readonly initialValue?: string
  readonly confirmLabel: string
  readonly cancelLabel: string
}

export interface ConfirmPopoverOptions {
  readonly anchorEl: PopoverAnchor
  readonly title: string
  readonly message: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  readonly danger?: boolean
}

export interface MenuItemSpec {
  readonly id: string
  readonly label: string
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly onSelect: () => void
}

export interface PopoverManager {
  openPrompt: (opts: PromptPopoverOptions) => Promise<string | null>
  openConfirm: (opts: ConfirmPopoverOptions) => Promise<boolean>
  openMenu: (anchorEl: PopoverAnchor, items: readonly MenuItemSpec[]) => void
  openCustom: (anchorEl: PopoverAnchor, buildBody: (close: () => void) => HTMLElement) => void
  close: () => void
  destroy: () => void
}

function isAnchorElement(anchor: PopoverAnchor): anchor is Element {
  return Boolean(anchor && typeof (anchor as Element).getBoundingClientRect === 'function')
}

function resolveAnchorRect(
  anchor: PopoverAnchor,
  fallbackRect: { left: number; top: number; bottom: number; width: number; height: number } | null,
): { left: number; top: number; bottom: number; width: number; height: number } {
  if (!isAnchorElement(anchor)) {
    return {
      left: anchor.x,
      top: anchor.y,
      bottom: anchor.y,
      width: 1,
      height: 1,
    }
  }
  const rect = anchor.getBoundingClientRect()
  if ((rect.width === 0 && rect.height === 0) && fallbackRect) {
    return fallbackRect
  }
  return {
    left: rect.left,
    top: rect.top,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  }
}

function positionPanel(
  panel: HTMLElement,
  anchor: PopoverAnchor,
  win: Window,
  fallbackRect: { left: number; top: number; bottom: number; width: number; height: number } | null,
): { left: number; top: number; bottom: number; width: number; height: number } {
  const rect = resolveAnchorRect(anchor, fallbackRect)
  const vw = win.innerWidth || 1280
  const vh = win.innerHeight || 800
  const pw = panel.offsetWidth || 260
  const ph = panel.offsetHeight || 120

  let left = Math.min(Math.max(8, rect.left), Math.max(8, vw - pw - 10))
  let top = rect.bottom + (isAnchorElement(anchor) ? 6 : 2)
  if (top + ph > vh - 10) {
    top = Math.max(8, rect.top - ph - 6)
  }
  if (rect.width === 0 && rect.height === 0) {
    left = Math.max(16, Math.round((vw - pw) / 2))
    top = Math.max(16, Math.round(vh * 0.25))
  }
  panel.style.left = `${Math.round(left)}px`
  panel.style.top = `${Math.round(top)}px`
  return rect
}

export function createPopoverManager(doc: Document, win: Window): PopoverManager {
  let activeEl: HTMLElement | null = null
  let activeOnDismiss: (() => void) | null = null
  let cleanupFns: Array<() => void> = []
  let lastAnchorRect: { left: number; top: number; bottom: number; width: number; height: number } | null = null

  function close(): void {
    const dismiss = activeOnDismiss
    activeOnDismiss = null
    for (const fn of cleanupFns) fn()
    cleanupFns = []
    activeEl?.remove()
    activeEl = null
    lastAnchorRect = null
    // 保证外部调用 close()/destroy() 时挂起的 openPrompt/openConfirm Promise 也能安全 settle
    dismiss?.()
  }

  function mountPanel(anchor: PopoverAnchor, panel: HTMLElement, onDismiss?: () => void): void {
    close()
    const portal = ensurePortal(doc)
    if (!portal) {
      onDismiss?.()
      return
    }
    for (const evtType of ['pointerdown', 'mousedown', 'click', 'contextmenu']) {
      panel.addEventListener(evtType, (e) => {
        e.stopPropagation()
        if (evtType === 'contextmenu') e.preventDefault()
      })
    }
    portal.appendChild(panel)
    activeEl = panel
    activeOnDismiss = onDismiss ?? null
    lastAnchorRect = positionPanel(panel, anchor, win, lastAnchorRect)

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
      }
    }
    const onPointerDown = (e: Event): void => {
      const target = e.target as Node | null
      if (target && panel.contains(target)) return
      if (target && isAnchorElement(anchor) && anchor.isConnected && anchor.contains(target)) return
      close()
    }
    doc.addEventListener('keydown', onKey, true)
    // 延后一帧绑定外部点击，避免触发弹窗的当前点击事件直接关闭它
    const tid = setTimeout(() => {
      doc.addEventListener('pointerdown', onPointerDown, true)
    }, 0)

    cleanupFns.push(() => {
      clearTimeout(tid)
      doc.removeEventListener('keydown', onKey, true)
      doc.removeEventListener('pointerdown', onPointerDown, true)
    })
  }

  function openPrompt(opts: PromptPopoverOptions): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false
      const settle = (val: string | null): void => {
        if (settled) return
        settled = true
        close()
        resolve(val)
      }

      const panel = markOwned(doc.createElement('div'))
      panel.className = 'atk-popover atk-popover-form'
      panel.setAttribute('role', 'dialog')

      const titleEl = doc.createElement('div')
      titleEl.className = 'atk-popover-title'
      titleEl.textContent = opts.title

      const input = doc.createElement('input')
      input.type = 'text'
      input.className = 'atk-input'
      input.placeholder = opts.placeholder
      input.value = opts.initialValue ?? ''

      const actions = doc.createElement('div')
      actions.className = 'atk-popover-actions'

      const cancelBtn = doc.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'atk-btn atk-btn-ghost'
      cancelBtn.textContent = opts.cancelLabel
      cancelBtn.addEventListener('click', () => settle(null))

      const confirmBtn = doc.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.className = 'atk-btn atk-btn-primary'
      confirmBtn.textContent = opts.confirmLabel
      const submit = (): void => {
        const val = input.value.trim()
        settle(val || null)
      }
      confirmBtn.addEventListener('click', submit)
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          submit()
        }
      })

      actions.append(cancelBtn, confirmBtn)
      panel.append(titleEl, input, actions)
      mountPanel(opts.anchorEl, panel, () => settle(null))
      input.focus()
      input.select()
    })
  }

  function openConfirm(opts: ConfirmPopoverOptions): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      const settle = (ok: boolean): void => {
        if (settled) return
        settled = true
        close()
        resolve(ok)
      }

      const panel = markOwned(doc.createElement('div'))
      panel.className = 'atk-popover atk-popover-form'
      panel.setAttribute('role', 'alertdialog')

      const titleEl = doc.createElement('div')
      titleEl.className = 'atk-popover-title'
      titleEl.textContent = opts.title

      const msgEl = doc.createElement('div')
      msgEl.className = 'atk-popover-desc'
      msgEl.textContent = opts.message

      const actions = doc.createElement('div')
      actions.className = 'atk-popover-actions'

      const cancelBtn = doc.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'atk-btn atk-btn-ghost'
      cancelBtn.textContent = opts.cancelLabel
      cancelBtn.addEventListener('click', () => settle(false))

      const confirmBtn = doc.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.className = opts.danger ? 'atk-btn atk-btn-danger' : 'atk-btn atk-btn-primary'
      confirmBtn.textContent = opts.confirmLabel
      confirmBtn.addEventListener('click', () => settle(true))

      actions.append(cancelBtn, confirmBtn)
      panel.append(titleEl, msgEl, actions)
      mountPanel(opts.anchorEl, panel, () => settle(false))
      confirmBtn.focus()
    })
  }

  function openMenu(anchorEl: PopoverAnchor, items: readonly MenuItemSpec[]): void {
    const panel = markOwned(doc.createElement('div'))
    panel.className = 'atk-popover atk-menu'
    panel.setAttribute('role', 'menu')

    for (const item of items) {
      if (item.separatorBefore) {
        const sep = doc.createElement('div')
        sep.className = 'atk-menu-sep'
        sep.setAttribute('role', 'separator')
        panel.appendChild(sep)
      }
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.role = 'menuitem'
      btn.setAttribute('data-atk-menu-id', item.id)
      btn.className = item.danger ? 'atk-menu-item is-danger' : 'atk-menu-item'
      btn.textContent = item.label
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        close()
        item.onSelect()
      })
      panel.appendChild(btn)
    }

    mountPanel(anchorEl, panel)
  }

  function openCustom(anchorEl: PopoverAnchor, buildBody: (closeFn: () => void) => HTMLElement): void {
    const panel = markOwned(doc.createElement('div'))
    panel.className = 'atk-popover'
    panel.setAttribute('role', 'dialog')
    panel.appendChild(buildBody(close))
    mountPanel(anchorEl, panel)
  }

  return {
    openPrompt,
    openConfirm,
    openMenu,
    openCustom,
    close,
    destroy: close,
  }
}
