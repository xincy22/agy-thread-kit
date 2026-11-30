import { markOwned } from '../host-bridge.ts'

export type ToastTone = 'info' | 'success' | 'error'

export interface ToastController {
  show: (message: string, tone?: ToastTone) => void
  destroy: () => void
}

const PORTAL_ID = 'atk-overlay-portal'

export function ensurePortal(doc: Document): HTMLElement | null {
  const body = doc.body
  if (!body) return null
  let portal = doc.getElementById(PORTAL_ID)
  if (!portal) {
    portal = markOwned(doc.createElement('div'))
    portal.id = PORTAL_ID
    portal.className = 'atk-portal'
    body.appendChild(portal)
  }
  return portal
}

export function createToastController(doc: Document, durationMs = 2600): ToastController {
  let currentEl: HTMLElement | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  function clear(): void {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    currentEl?.remove()
    currentEl = null
  }

  function show(message: string, tone: ToastTone = 'info'): void {
    const portal = ensurePortal(doc)
    if (!portal || !message) return
    clear()
    const el = markOwned(doc.createElement('div'))
    el.className = 'atk-toast'
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.setAttribute('data-tone', tone)
    el.textContent = message
    portal.appendChild(el)
    currentEl = el
    timer = setTimeout(() => {
      clear()
    }, durationMs)
  }

  return {
    show,
    destroy: clear,
  }
}
