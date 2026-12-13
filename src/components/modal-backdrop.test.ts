import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/*
  A dialog holding typed-in work must not close on a backdrop click (user, 28 Nov 2026: "if i tab
  off ... it just deleted all progress"). On desktop, the click that brings the window back after
  tabbing away often lands on the dark backdrop, and that used to close the dice window and throw
  away every roll. The repo has no DOM test environment, so these pin the wiring in the source,
  the same way seed-hidden.test.ts does.
*/
const here = dirname(fileURLToPath(import.meta.url))
const ui = readFileSync(join(here, 'ui.tsx'), 'utf8')
const keys = readFileSync(join(here, '..', 'screens', 'KeysScreen.tsx'), 'utf8')

describe('dialogs with typed-in work survive a backdrop click', () => {
  it('Modal ignores the backdrop click when keepOnBackdrop is set, and only then', () => {
    expect(ui).toMatch(/onClick=\{keepOnBackdrop \? undefined : onClose\}/)
    // Escape and the close button still close it: the keydown handler is unconditional.
    expect(ui).toMatch(/e\.key === 'Escape' && onClose\(\)/)
  })

  it('the dice window keeps its rolls once any roll is entered', () => {
    expect(keys).toMatch(/title=\{t\('keys\.dice\.title'\)\} keepOnBackdrop=\{rolls\.length > 0\}/)
  })

  it('the import window keeps typed seed words', () => {
    expect(keys).toMatch(/title=\{t\('keys\.import'\)\} keepOnBackdrop=\{mnemonic\.trim\(\)\.length > 0\}/)
  })
})
