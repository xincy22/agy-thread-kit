import { markOwned } from '../host-bridge.ts'
import { ensurePortal } from './toast.ts'

export interface PromptPopoverOptions {
  readonly anchorEl: Element
  readonly title: string
  readonly placeholder: string
  readonly initialValue?: string
  readonly confirmLabel: string
  readonly cancelLabel: string
}

export interface ConfirmPopoverOptions {
  readonly anchorEl: Element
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
  readonly onSelect: () => void
}

export interface PopoverManager {
  openPrompt: (opts: PromptPopoverOptions) => Promise<string | null>
  openConfirm: (opts: ConfirmPopoverOptions) => Promise<boolean>
  openMenu: (anchorEl: Element, items: readonly MenuItemSpec[]) => void
  openCustom: (anchorEl: Element, buildBody: (close: () => void) => HTMLElement) => void
  close: () => void
  destroy: () => void
}

function positionPanel(panel: HTMLElement, anchorEl: Element, win: Window): void {
  const rect = anchorEl.getBoundingClientRect()
  const vw = win.innerWidth || 1280
  const vh = win.innerHeight || 800
  const pw = panel.offsetWidth || 260
  const ph = panel.offsetHeight || 120

  let left = Math.min(Math.max(8, rect.left), Math.max(8, vw - pw - 10))
  let top = rect.bottom + 6
  if (top + ph > vh - 10) {
    top = Math.max(8, rect.top - ph - 6)
  }
  if (rect.width === 0 && rect.height === 0) {
    left = Math.max(16, Math.round((vw - pw) / 2))
    top = Math.max(16, Math.round(vh * 0.25))
  }
  panel.style.left = `${Math.round(left)}px`
  panel.style.top = `${Math.round(top)}px`
}

export function createPopoverManager(doc: Document, win: Window): PopoverManager {
  let activeEl: HTMLElement | null = null
  let cleanupFns: Array<() => void> = []

  function close(): void {
    for (const fn of cleanupFns) fn()
    cleanupFns = []
    activeEl?.remove()
    activeEl = null
  }

  function mountPanel(anchorEl: Element, panel: HTMLElement, onDismiss?: () => void): void {
    close()
    const portal = ensurePortal(doc)
    if (!portal) {
      onDismiss?.()
      return
    }
    portal.appendChild(panel)
    activeEl = panel
    positionPanel(panel, anchorEl, win)

    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        close()
        onDismiss?.()
      }
    }
    const onPointerDown = (e: Event): void => {
      const target = e.target as Node | null
      if (target && (panel.contains(target) || anchorEl.contains(target))) return
      close()
      onDismiss?.()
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

  function openMenu(anchorEl: Element, items: readonly MenuItemSpec[]): void {
    const panel = markOwned(doc.createElement('div'))
    panel.className = 'atk-popover atk-menu'
    panel.setAttribute('role', 'menu')

    for (const item of items) {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.role = 'menuitem'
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

  function openCustom(anchorEl: Element, buildBody: (closeFn: () => void) => HTMLElement): void {
    const panel = markOwned(doc.createElement('div'))
    panel.className = 'atk-popover'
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
