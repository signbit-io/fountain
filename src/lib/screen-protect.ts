import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { IS_IOS, IS_MOBILE } from './platform'

/*
  Guarding a screen that shows a seed phrase: the words shown after creating a key, the words
  revealed again, and the words typed or pasted to import a key (security review C10 and iOS-2,
  2026-11-28, and the fix review after it).

  - DESKTOP: the window is hidden from screenshots, screen recording and screen sharing while such
    a screen is mounted (the Rust command `set_seed_protection`, Windows and macOS). Not
    window-wide on purpose: Fountain is filmed for the guides and tutorials, so every other screen
    stays capturable.
  - iOS: the app-switcher snapshot is taken as the app leaves, and a web view cannot opt out, so
    the screen is told to drop the words (`onBackground`) the moment the app starts to leave.
    ⚠️ JS events reach the page late on iOS; a native `willResignActive` cover view is still a
    blocker before the iOS release (docs/android-port.md).
  - Android: nothing here. FLAG_SECURE already covers the whole window.
*/

/** Screens currently showing words, so two at once cannot switch protection off early. */
let guarded = 0

/**
 * Switch the desktop window's capture protection. Best effort and never throws: outside the
 * Tauri shell (a plain browser in development) there is nothing to protect, and a failure must
 * not stop the words from showing to their owner.
 */
export async function setSeedProtection(on: boolean): Promise<void> {
  if (IS_MOBILE) return
  try {
    await invoke('set_seed_protection', { on })
  } catch {
    /* no Tauri shell, or the OS refused: the words still show */
  }
}

/** A guarded screen mounted: protection goes on with the first one. */
export function acquireSeedProtection(): void {
  guarded += 1
  if (guarded === 1) void setSeedProtection(true)
}

/**
 * A guarded screen unmounted. The turn-off waits one microtask (Co-Lead review, 2026-11-28): when
 * one guarded screen hands over to another in a single React commit (the dice window closing as
 * the new key's words appear), React runs the old cleanup before the new effect, so the count
 * goes 1 → 0 → 1. Checking again after the commit means protection never drops in between.
 */
export function releaseSeedProtection(): void {
  guarded -= 1
  queueMicrotask(() => {
    if (guarded === 0) void setSeedProtection(false)
  })
}

/**
 * Use on every screen that shows a seed phrase. Protection is on while it is mounted (and off
 * once the last such screen unmounts: closed, timed out, or the app locked). On iOS,
 * `onBackground` runs as soon as the app starts to leave the screen.
 */
export function useSeedScreenGuard(onBackground: () => void): void {
  const cb = useRef(onBackground)
  cb.current = onBackground

  useEffect(() => {
    acquireSeedProtection()
    return releaseSeedProtection
  }, [])

  useEffect(() => {
    if (!IS_IOS) return
    // visibilitychange also fires on the way BACK, so only "hidden" counts there. pagehide and
    // blur only fire on the way out, and blur arrives first (at resign-active), so they always count.
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') cb.current()
    }
    const onLeave = () => cb.current()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onLeave)
    window.addEventListener('blur', onLeave)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onLeave)
      window.removeEventListener('blur', onLeave)
    }
  }, [])
}
