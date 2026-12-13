import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
  🚨 Every screen that shows a seed phrase is guarded (security review C10 + iOS-2, 2026-11-28,
  and the fix review after it): capture protection on the desktop while it is open, and on iOS the
  words are dropped as the app leaves, because iOS keeps a picture of the screen for the app
  switcher and a web view cannot opt out the way Android's FLAG_SECURE does. Source scrape (no DOM
  in this repo's tests).
*/
const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
const KEYS = read('src/screens/KeysScreen.tsx')
const GUARD = read('src/lib/screen-protect.ts')
const between = (a: string, b: string) => KEYS.slice(KEYS.indexOf(a), KEYS.indexOf(b))

describe('🚨 useSeedScreenGuard', () => {
  it('turns protection on while mounted and off once the last guarded screen unmounts', () => {
    expect(GUARD).toMatch(/guarded \+= 1\s*if \(guarded === 1\) void setSeedProtection\(true\)/)
    // Off is deferred a microtask so a handoff between two guarded screens never drops it
    // (behaviour pinned in lib/screen-protect.test.ts).
    expect(GUARD).toMatch(/guarded -= 1\s*queueMicrotask\(\(\) => \{\s*if \(guarded === 0\) void setSeedProtection\(false\)/)
    expect(GUARD).toMatch(/acquireSeedProtection\(\)\s*return releaseSeedProtection/)
  })
  it('on iOS: "hidden" only for visibilitychange, and pagehide and blur ALWAYS drop the words', () => {
    const ios = GUARD.slice(GUARD.indexOf('if (!IS_IOS) return'))
    expect(ios).toMatch(/const onVisibility = \(\) => \{\s*if \(document\.visibilityState === 'hidden'\) cb\.current\(\)/)
    expect(ios).toMatch(/const onLeave = \(\) => cb\.current\(\)/)
    expect(ios).toMatch(/addEventListener\('visibilitychange', onVisibility\)/)
    expect(ios).toMatch(/addEventListener\('pagehide', onLeave\)/)
    expect(ios).toMatch(/addEventListener\('blur', onLeave\)/)
  })
})

describe('🚨 every screen that shows the words uses it', () => {
  it('the word grid (after creating a key, and Reveal seed) closes itself through the timer path', () => {
    expect(between('function SeedWords(', 'function RevealMnemonic(')).toMatch(/useSeedScreenGuard\(\(\) => expire\.current\(\)\)/)
    // Both windows that show the words render SeedWords.
    expect(KEYS.match(/<SeedWords /g)?.length).toBe(2)
  })
  it('the import window clears the typed words', () => {
    expect(between('function ImportKeyModal(', 'function DiceKeyModal(')).toMatch(/useSeedScreenGuard\(\(\) => setMnemonic\(''\)\)/)
  })
  it('the dice window clears the rolls (they are seed material; dice-entropy.test.ts pins the rest)', () => {
    expect(between('function DiceKeyModal(', 'function SeedWords(')).toMatch(/useSeedScreenGuard\(\(\) => update\(''\)\)/)
  })
  it('the only other place a seed is entered or shown is those four', () => {
    expect(KEYS.match(/<SeedPhraseInput /g)?.length).toBe(1)
    expect(KEYS.match(/useSeedScreenGuard\(/g)?.length).toBe(3)
  })
})
