import { useEffect, useState } from 'react'

// A keyboard is far taller than any browser toolbar, so a drop of this many px
// in the visible area means the keyboard rather than the address bar.
const MIN_KEYBOARD_HEIGHT = 120
const CLOSE_ANIMATION_MS = 300
const NON_TYPING_INPUTS = ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'date', 'month', 'time']

function isTyping() {
  const el = document.activeElement
  if (!el) return false
  if (el.tagName === 'TEXTAREA') return true
  return el.tagName === 'INPUT' && !NON_TYPING_INPUTS.includes(el.type)
}

function isKeyboardUp() {
  const vv = window.visualViewport
  if (!vv || !isTyping()) return false
  return window.innerHeight - vv.height * vv.scale > MIN_KEYBOARD_HEIGHT
}

// iOS can keep fixed elements where the keyboard pushed them until the next
// scroll, so scroll by 1px and back.
function resetFixedPosition() {
  const y = window.scrollY
  window.scrollTo(0, y > 0 ? y - 1 : 1)
  requestAnimationFrame(() => window.scrollTo(0, y))
}

/** True while the on-screen keyboard is up, until the page has settled after it closes. */
export function useKeyboardOpen() {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const check = () => { if (isKeyboardUp()) setOpen(true) }
    check()
    vv.addEventListener('resize', check)
    document.addEventListener('focusin', check)
    return () => {
      vv.removeEventListener('resize', check)
      document.removeEventListener('focusin', check)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    // Polled because closing a popup can remove the focused input without any
    // blur event, and iOS doesn't always report the viewport growing back.
    let closedAt = null
    const timer = setInterval(() => {
      if (isKeyboardUp()) { closedAt = null; return }
      if (closedAt === null) { closedAt = Date.now(); return }
      if (Date.now() - closedAt < CLOSE_ANIMATION_MS) return
      resetFixedPosition()
      setOpen(false)
    }, 100)
    return () => clearInterval(timer)
  }, [open])

  return open
}
