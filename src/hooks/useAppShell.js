import { useEffect } from 'react'

const KEYBOARD_CLOSE_MS = 350

function isTyping() {
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)
}

/**
 * Keeps the app frame (.appContainer) the full height of the screen.
 *
 * In an iPhone home-screen app, iOS can go on reporting the keyboard-sized
 * screen after the keyboard closes, which left everything pinned to the bottom
 * floating mid-screen. So there the frame keeps the tallest height seen for the
 * current orientation, and the page is scrolled back once typing ends.
 */
export function useAppShell() {
  useEffect(() => {
    const root = document.documentElement
    root.classList.add('appShell')

    // navigator.standalone only exists on iOS. Other platforms use 100dvh from the stylesheet.
    if (window.navigator.standalone !== true) {
      return () => root.classList.remove('appShell')
    }

    let width = 0
    let height = 0
    const measure = () => {
      if (window.innerWidth !== width) {
        width = window.innerWidth
        height = 0
      }
      if (window.innerHeight > height) {
        height = window.innerHeight
        root.style.setProperty('--app-height', `${height}px`)
      }
    }

    let timer
    const settle = () => {
      measure()
      clearTimeout(timer)
      timer = setTimeout(() => {
        measure()
        if (!isTyping()) window.scrollTo(0, 0)
      }, KEYBOARD_CLOSE_MS)
    }

    settle()
    const vv = window.visualViewport
    window.addEventListener('resize', settle)
    document.addEventListener('focusout', settle)
    vv?.addEventListener('resize', settle)
    vv?.addEventListener('scroll', settle)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('resize', settle)
      document.removeEventListener('focusout', settle)
      vv?.removeEventListener('resize', settle)
      vv?.removeEventListener('scroll', settle)
      root.style.removeProperty('--app-height')
      root.classList.remove('appShell')
    }
  }, [])
}
