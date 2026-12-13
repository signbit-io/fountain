import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearSettings, readDiceRolls, writeDiceRolls } from '../lib/activity'
import { DICE_CONFIRM_PHRASE, diceConfirmTyped } from '../lib/dice-entropy'

/*
  🎲 Dice rolls are an ADVANCED option (user, 2026-11-28: "move die option into settings. with an
  advance user warning popup before creating die/key"). Off by default in Settings, Advanced; the
  Keys screen shows "Add your own dice rolls" only when it is on; every start goes through an
  advanced-user warning first, and Cancel there never opens the dice window. The setting is
  tested for real; the screen wiring by source, since this repo's tests have no DOM.
*/

class MemStorage {
  private m = new Map<string, string>()
  getItem(k: string) {
    return this.m.has(k) ? (this.m.get(k) as string) : null
  }
  setItem(k: string, v: string) {
    this.m.set(k, v)
  }
  size() {
    return this.m.size
  }
  removeItem(k: string) {
    this.m.delete(k)
  }
}

beforeEach(() => {
  ;(globalThis as unknown as { localStorage: MemStorage }).localStorage = new MemStorage()
  writeDiceRolls(false)
})

/*
  On for one session only (user, 2026-11-29: "off by default, and on lock. so u have to switch it
  on every login"): held in memory, never stored, and turned off by every lock.
*/
describe('the setting', () => {
  it('is off on a fresh start', () => {
    expect(readDiceRolls()).toBe(false)
  })
  it('round-trips on and off', () => {
    writeDiceRolls(true)
    expect(readDiceRolls()).toBe(true)
    writeDiceRolls(false)
    expect(readDiceRolls()).toBe(false)
  })
  it('only a literal true turns it on', () => {
    writeDiceRolls('on' as unknown as boolean)
    expect(readDiceRolls()).toBe(false)
    writeDiceRolls(1 as unknown as boolean)
    expect(readDiceRolls()).toBe(false)
  })
  it('is never written to storage, so a restart starts it off', () => {
    writeDiceRolls(true)
    expect((localStorage as unknown as MemStorage).size()).toBe(0)
  })
  it('ignores a value a 0.6.7 dev build stored', () => {
    localStorage.setItem('signbit.dice', 'on')
    expect(readDiceRolls()).toBe(false)
  })
  it('is cleared by a device reset, with the old stored value', () => {
    writeDiceRolls(true)
    localStorage.setItem('signbit.dice', 'on')
    clearSettings()
    expect(readDiceRolls()).toBe(false)
    expect(localStorage.getItem('signbit.dice')).toBeNull()
  })
})

const KEYSTORE = readFileSync(join(process.cwd(), 'src/lib/keystore.tsx'), 'utf8')

describe('🚨 the keystore', () => {
  it('every lock, manual or idle, switches dice rolls off', () => {
    const lock = KEYSTORE.slice(KEYSTORE.indexOf('const lock = useCallback('), KEYSTORE.indexOf('const addEntry = useCallback('))
    expect(lock).toMatch(/writeDiceRolls\(false\)/)
  })
  it('restoring over this device (keystore file or backup) switches dice rolls off too', () => {
    for (const [from, to] of [
      ['const restoreFrom = useCallback(', 'const restoreFromBackup = useCallback('],
      ['const restoreFromBackup = useCallback(', 'const lock = useCallback('],
    ]) {
      const fn = KEYSTORE.slice(KEYSTORE.indexOf(from), KEYSTORE.indexOf(to))
      expect(fn, from).toMatch(/writeDiceRolls\(false\)/)
    }
  })
  it('refuses a dice key while the switch is off, before any rolls are used', () => {
    const fn = KEYSTORE.slice(KEYSTORE.indexOf('const createKeyFromDice = useCallback('))
    const guard = fn.indexOf('if (!readDiceRolls()) throw')
    expect(guard).toBeGreaterThan(0)
    expect(guard).toBeLessThan(fn.indexOf('diceMnemonic('))
  })
})

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
const KEYS = read('src/screens/KeysScreen.tsx')
const SETTINGS = read('src/screens/SettingsScreen.tsx')
const BAR = KEYS.slice(KEYS.indexOf('function CreateBar('), KEYS.indexOf('function ImportKeyModal('))
const ADV = SETTINGS.slice(SETTINGS.indexOf('function Advanced('), SETTINGS.indexOf('function DiceWarningModal('))
const WARNING = SETTINGS.slice(SETTINGS.indexOf('function DiceWarningModal('), SETTINGS.indexOf('function AutoLock'))

describe('the confirm phrase', () => {
  it('is "I UNDERSTAND", any case, spaces around it ignored', () => {
    expect(DICE_CONFIRM_PHRASE).toBe('I UNDERSTAND')
    for (const ok of ['I UNDERSTAND', 'i understand', '  I Understand  ', 'i UNDERSTAND\n']) expect(diceConfirmTyped(ok), ok).toBe(true)
  })
  it('refuses anything else', () => {
    for (const bad of ['', 'I UNDERSTAN', 'I UNDERSTAND.', 'IUNDERSTAND', 'I  UNDERSTAND', 'yes', 'REPLACE']) expect(diceConfirmTyped(bad), bad).toBe(false)
  })
})

/*
  The warning with "I UNDERSTAND" is on the Settings switch (user, 2026-11-29: "move I UNDERSTAND
  to the advance user toggle"): switching ON asks, switching off does not.
*/
describe('🚨 Settings, Advanced', () => {
  it('has the switch', () => {
    expect(SETTINGS).toMatch(/<Advanced \/>/)
    expect(ADV).toMatch(/const \[dice, setDice\] = useState\(readDiceRolls\)/)
  })

  it('switching on opens the warning and turns nothing on by itself', () => {
    expect(ADV).toMatch(/onChange=\{\(value\) => \{\s*if \(value\) \{\s*setAsking\(true\)\s*return\s*\}\s*setDice\(false\)\s*writeDiceRolls\(false\)\s*\}\}/)
  })

  it('only the warning\'s continue turns it on', () => {
    expect(ADV.match(/writeDiceRolls\(true\)/g)?.length).toBe(1)
    expect(ADV.match(/setDice\(true\)/g)?.length).toBe(1)
    expect(ADV).toMatch(/<DiceWarningModal\s+onContinue=\{\(\) => \{\s*setAsking\(false\)\s*setDice\(true\)\s*writeDiceRolls\(true\)\s*\}\}\s+onClose=\{\(\) => setAsking\(false\)\}/)
    expect(SETTINGS.match(/<DiceWarningModal\b/g)?.length).toBe(1)
    expect(SETTINGS).not.toMatch(/writeDiceRolls\(value\)/)
  })

  it('Cancel on the warning only closes it; continue is the explicit "I understand"', () => {
    expect(WARNING).toMatch(/<Button type="button" variant="ghost" onClick=\{onClose\}>\s*\{t\('common\.cancel'\)\}/)
    expect(WARNING).toMatch(/<Button type="submit" disabled=\{!confirmed\}>\s*\{t\('keys\.dice\.gateContinue'\)\}/)
    expect(WARNING).toMatch(/<Modal open onClose=\{onClose\}/)
  })

  it('continue stays disabled until "I UNDERSTAND" is typed, and Enter cannot skip it', () => {
    expect(WARNING).toMatch(/const confirmed = diceConfirmTyped\(typed\)/)
    expect(WARNING).toMatch(/if \(confirmed\) onContinue\(\)/)
    // onContinue is reached only through that guarded submit.
    expect(WARNING.match(/onContinue\(\)/g)?.length).toBe(1)
    expect(WARNING).not.toMatch(/onClick=\{onContinue\}/)
    expect(WARNING).toMatch(/<Input\s+value=\{typed\}\s+onChange=\{\(ev\) => setTyped\(ev\.target\.value\)\}/)
    // The same label RestoreScreen uses for REPLACE, with the English phrase in every language.
    expect(WARNING).toMatch(/t\('reset\.typeToConfirm', \{ word: DICE_CONFIRM_PHRASE \}\)/)
  })

  it('the typed phrase starts empty every time the warning opens', () => {
    // Held in the warning's own state, and the warning is mounted only while it shows.
    expect(WARNING).toMatch(/const \[typed, setTyped\] = useState\(''\)/)
    expect(WARNING.match(/setTyped\(/g)?.length).toBe(1)
    expect(ADV).toMatch(/\{asking && \(\s*<DiceWarningModal/)
  })
})

describe('🚨 the Keys screen', () => {
  it('reads the setting, and shows the link only when it is on', () => {
    expect(BAR).toMatch(/const \[diceEnabled\] = useState\(readDiceRolls\)/)
    // The link is the only place keys.dice.open appears, and it sits inside the diceEnabled gate.
    expect(KEYS.match(/t\('keys\.dice\.open'\)/g)?.length).toBe(1)
    expect(BAR).toMatch(/\{diceEnabled && \(\s*<button\s+type="button"\s+onClick=\{\(\) => setDicing\(true\)\}[\s\S]*?\{t\('keys\.dice\.open'\)\}\s*<\/button>\s*\)\}/)
  })

  it('the dice window cannot render with the setting off', () => {
    expect(BAR).toMatch(/\{diceEnabled && dicing && \(\s*<DiceKeyModal/)
    expect(KEYS.match(/<DiceKeyModal\b/g)?.length).toBe(1)
    expect(KEYS.match(/setDicing\(true\)/g)?.length).toBe(1)
  })

  it('cannot switch the setting on itself', () => {
    expect(KEYS).not.toMatch(/writeDiceRolls|localStorage/)
  })
})
