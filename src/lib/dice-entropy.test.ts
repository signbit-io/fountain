import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { mnemonicToEntropy, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'
import {
  DICE_ROLLS_FOR_24_WORDS,
  addRoll,
  checkRolls,
  diceGate,
  diceMnemonic,
  diceOnlyEntropy,
  diceOnlyMnemonic,
  mixEntropy,
  mixedMnemonic,
  rollsFromText,
  undoRoll,
} from './dice-entropy.js'

/*
  🎲 Dice-roll entropy (gates 7e). The dice-only vectors are pinned to EXTERNAL sources: a vector
  computed only by our own code would prove nothing, since a wrong method would agree with itself.

   - Coldcard, "Verifying Dice Roll Math": https://coldcard.com/docs/verifying-dice-roll-math/
     rolls "123456" → sha256 8d969eef…6c92 → "mirror reject … rather garment" (their rolls.py).
   - SeedSigner's own test suite, tests/test_mnemonic_generation.py at commit
     9b640ade2d509a773bde3594b0eb72595857d355
     https://github.com/SeedSigner/seedsigner/blob/9b640ade2d509a773bde3594b0eb72595857d355/tests/test_mnemonic_generation.py
     (test_verify_against_coldcard_sample and test_known_dice_rolls, 99-roll vectors).

  Independent cross-check, 2026-11-28 (python 3.10 hashlib + the official BIP-39 english.txt from
  github.com/bitcoin/bips/blob/master/bip-0039/english.txt, sha256 2f5eed53…dbda, no wallet library):
    e = sha256(rolls.encode('ascii')).digest(); cs = sha256(e).digest()[0]
    bits = int.from_bytes(e, 'big') << 8 | cs; words = [wl[(bits >> 11*(23-i)) & 2047] for i in range(24)]
  printed exactly the words below for "123456", SEEDSIGNER_A and SEEDSIGNER_C.
*/

const COLDCARD_ROLLS = '123456'
const COLDCARD_HASH = '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92'
const COLDCARD_WORDS =
  'mirror reject rookie talk pudding throw happy era myth already payment own sentence push head sting video explain letter bomb casual hotel rather garment'

const SEEDSIGNER_A = '522222222222222222222222222222222222222222222555555555555555555555555555555555555555555555555555555'
const SEEDSIGNER_A_WORDS =
  'resource timber firm banner horror pupil frozen main pear direct pioneer broken grid core insane begin sister pony end debate task silk empty curious'
const SEEDSIGNER_B = '222222222222222222222222222222222222222222222555555555555555555555555555555555555555555555555555555'
const SEEDSIGNER_B_WORDS =
  'garden uphold level clog sword globe armor issue two cute scorpion improve verb artwork blind tail raw butter combine move produce foil feature wave'
const SEEDSIGNER_C = '222222222222222222222222222222222222222222222555555555555555555555555555555555555555555555555555556'
const SEEDSIGNER_C_WORDS =
  'lizard broken love tired depend eyebrow excess lonely advance father various cram ignore panic feed plunge miss regret boring unique galaxy fan detail fly'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

/** Seeded PRNG (mulberry32) so the false-positive measurement is the same on every run. */
function prng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function honestRolls(rand: () => number, n = DICE_ROLLS_FOR_24_WORDS): string {
  let s = ''
  for (let i = 0; i < n; i++) s += String(1 + Math.floor(rand() * 6))
  return s
}
/** A 99-roll honest sequence that trips no check (the first one the seeded PRNG gives). */
function cleanRolls(): string {
  const rand = prng(7)
  for (;;) {
    const r = honestRolls(rand)
    if (checkRolls(r).length === 0) return r
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('🎲 dice only = SHA-256 of the rolls as ASCII digits (external vectors)', () => {
  it('matches Coldcard’s published hash and words for "123456"', () => {
    expect(hex(diceOnlyEntropy(COLDCARD_ROLLS))).toBe(COLDCARD_HASH)
    expect(diceOnlyMnemonic(COLDCARD_ROLLS)).toBe(COLDCARD_WORDS)
  })

  it('matches SeedSigner’s published 99-roll vectors', () => {
    expect(SEEDSIGNER_A).toHaveLength(99)
    expect(diceOnlyMnemonic(SEEDSIGNER_A)).toBe(SEEDSIGNER_A_WORDS)
    expect(diceOnlyMnemonic(SEEDSIGNER_B)).toBe(SEEDSIGNER_B_WORDS)
    // One roll different at the end → an unrelated phrase, as a hash must give.
    expect(diceOnlyMnemonic(SEEDSIGNER_C)).toBe(SEEDSIGNER_C_WORDS)
  })

  it('gives a valid 24-word phrase holding the full 32-byte hash', () => {
    const m = diceOnlyMnemonic(SEEDSIGNER_A)
    expect(m.split(' ')).toHaveLength(24)
    expect(validateMnemonic(m, wordlist)).toBe(true)
    expect(hex(mnemonicToEntropy(m, wordlist))).toBe(hex(diceOnlyEntropy(SEEDSIGNER_A)))
  })

  it('refuses anything but the digits 1-6 rather than hashing a different string', () => {
    for (const bad of ['', '1234567', '0123', '12 34', '12\n']) {
      expect(() => diceOnlyEntropy(bad)).toThrow()
    }
  })
})

describe('🎲 roll input', () => {
  it('keeps the digits 1-6 in order and ignores everything else', () => {
    expect(rollsFromText('1, 2 3-4\n5x6 7 0 9')).toBe('123456')
  })
  it('caps at 99 rolls', () => {
    expect(rollsFromText('3'.repeat(150))).toHaveLength(99)
    expect(addRoll('1'.repeat(99), 2)).toBe('1'.repeat(99))
  })
  it('a tap adds one face; anything not 1-6 is ignored; undo drops the last', () => {
    expect(addRoll('12', 6)).toBe('126')
    expect(addRoll('12', 0)).toBe('12')
    expect(addRoll('12', 7)).toBe('12')
    expect(undoRoll('126')).toBe('12')
    expect(undoRoll('')).toBe('')
  })
})

describe('🚨 mix = OS randomness XOR SHA-256(rolls): never weaker than a plain key', () => {
  const os1 = new Uint8Array(32).map((_, i) => i + 1)
  const os2 = new Uint8Array(32).map((_, i) => 255 - i)

  it('same rolls, different OS bytes → different words (one-to-one in the OS bytes)', () => {
    const a = mixEntropy(os1, SEEDSIGNER_A)
    const b = mixEntropy(os2, SEEDSIGNER_A)
    expect(hex(a)).not.toBe(hex(b))
    // And the OS bytes come back out exactly, which is what one-to-one means: no two OS draws
    // collapse onto one seed, so bad rolls cannot shrink the space of possible seeds.
    const dice = diceOnlyEntropy(SEEDSIGNER_A)
    expect(hex(a.map((x, i) => x ^ dice[i]))).toBe(hex(os1))
  })

  it('never equals dice only for the same rolls, unless the OS bytes are all zero', () => {
    expect(hex(mixEntropy(os1, COLDCARD_ROLLS))).not.toBe(COLDCARD_HASH)
    expect(hex(mixEntropy(new Uint8Array(32), COLDCARD_ROLLS))).toBe(COLDCARD_HASH)
  })

  it('two mixed keys from the same rolls differ, and neither is the dice-only key', () => {
    const a = mixedMnemonic(SEEDSIGNER_A)
    const b = mixedMnemonic(SEEDSIGNER_A)
    expect(a).not.toBe(b)
    expect(a).not.toBe(SEEDSIGNER_A_WORDS)
    expect(validateMnemonic(a, wordlist)).toBe(true)
    expect(a.split(' ')).toHaveLength(24)
  })

  it('draws 32 bytes from crypto.getRandomValues, never Math.random', () => {
    const spy = vi.spyOn(globalThis.crypto, 'getRandomValues')
    const mathRandom = vi.spyOn(Math, 'random')
    mixedMnemonic(SEEDSIGNER_A)
    const requested = spy.mock.calls.reduce((n, [buf]) => n + (buf as Uint8Array).length, 0)
    expect(requested).toBeGreaterThanOrEqual(32)
    expect(mathRandom).not.toHaveBeenCalled()
  })

  it('FAILS when getRandomValues throws, and never falls back to dice only', () => {
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => {
      throw new Error('no CSPRNG')
    })
    expect(() => mixedMnemonic(SEEDSIGNER_A)).toThrow('no CSPRNG')
    // Through the entry the UI uses, with rolls the gate accepts: still no key.
    expect(diceGate('mix', cleanRolls(), false).ok).toBe(true)
    expect(() => diceMnemonic('mix', cleanRolls(), false)).toThrow('no CSPRNG')
  })

  it('refuses an OS source that returns all zeros (that would be the dice-only key)', () => {
    const zeros = (buf: Uint8Array) => buf.fill(0)
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(zeros as unknown as typeof crypto.getRandomValues)
    expect(() => mixedMnemonic(SEEDSIGNER_A)).toThrow()
  })
})

describe('🎲 checks on the rolls', () => {
  it('honest random 99-roll sequences trip a warning at most ~1% of the time (50,000 seeded)', () => {
    const N = 50_000
    const rand = prng(20261128)
    let flagged = 0
    const byKind: Record<string, number> = {}
    for (let i = 0; i < N; i++) {
      const w = checkRolls(honestRolls(rand))
      if (w.length > 0) flagged++
      for (const x of w) byKind[x.kind] = (byKind[x.kind] ?? 0) + 1
    }
    const rate = flagged / N
    // Measured 2026-11-28 at this seed; logged so a threshold change shows its cost.
    console.info(`dice checks: false positives ${(rate * 100).toFixed(2)}%`, byKind)
    expect(rate).toBeLessThanOrEqual(0.01)
    // And not zero: a check that never fires on anything honest at all is usually not running.
    expect(rate).toBeGreaterThan(0)
  })

  it('the obvious fakes always trip', () => {
    const fakes: Record<string, string> = {
      'one face': '6'.repeat(99),
      'counting up': '123456'.repeat(17).slice(0, 99),
      'counting down': '654321'.repeat(17).slice(0, 99),
      'two faces alternating': '12'.repeat(50).slice(0, 99),
      'a short block repeated': '3152643'.repeat(15).slice(0, 99),
      'a longer block repeated': '25146352163415263'.repeat(6).slice(0, 99),
      'runs of six back to back': '111111222222333333444444555555666666'.repeat(3).slice(0, 99),
      'never a 6': ((r) => honestRolls(prng(3)).replace(/6/g, () => String(1 + Math.floor(r() * 5))))(prng(9)),
      'mostly one face': ('1'.repeat(10) + '23456').repeat(7).slice(0, 99),
      'the SeedSigner test string': SEEDSIGNER_A,
      // Co-Lead review: 50 honest rolls, then the same rolls pasted again.
      '50 rolls pasted twice': ((half) => half + half.slice(0, 49))(honestRolls(prng(11), 50)),
    }
    for (const [name, rolls] of Object.entries(fakes)) {
      expect(rolls, name).toMatch(/^[1-6]{99}$/)
      expect(checkRolls(rolls).length, name).toBeGreaterThan(0)
    }
  })

  it('names what it found', () => {
    expect(checkRolls(cleanRolls().slice(0, 90) + '4444444'.slice(0, 9)).map((w) => w.kind)).toContain('longRun')
    expect(checkRolls(cleanRolls().slice(0, 90) + '123456123').map((w) => w.kind)).toContain('sequence')
    expect(checkRolls('3152643'.repeat(15).slice(0, 99)).map((w) => w.kind)).toContain('repeatedBlock')
    expect(checkRolls('111111222222333333444444555555666666'.repeat(3).slice(0, 99)).map((w) => w.kind)).toContain('sticky')
    expect(checkRolls(('1'.repeat(5) + '23456').repeat(9).slice(0, 99)).map((w) => w.kind)).toContain('lopsided')
  })
})

describe('🚨 the gate: dice only blocks, mix advises', () => {
  const clean = cleanRolls()
  const fake = '123456'.repeat(17).slice(0, 99)

  it('dice only with fewer than 99 rolls is blocked, with no override', () => {
    const short = clean.slice(0, 98)
    expect(diceGate('diceOnly', short, false).ok).toBe(false)
    expect(diceGate('diceOnly', short, true).ok).toBe(false)
    expect(() => diceMnemonic('diceOnly', short, true)).toThrow()
  })

  it('dice only with a warning is blocked until the override is ticked', () => {
    const g = diceGate('diceOnly', fake, false)
    expect(g.ok).toBe(false)
    expect(g.needsOverride).toBe(true)
    expect(() => diceMnemonic('diceOnly', fake, false)).toThrow()
    expect(diceGate('diceOnly', fake, true).ok).toBe(true)
    expect(diceMnemonic('diceOnly', fake, true)).toBe(diceOnlyMnemonic(fake))
  })

  it('dice only with 99 clean rolls needs no override', () => {
    const g = diceGate('diceOnly', clean, false)
    expect(g).toMatchObject({ ok: true, tooFew: false, needsOverride: false, warnings: [] })
    expect(diceMnemonic('diceOnly', clean, false)).toBe(diceOnlyMnemonic(clean))
  })

  it('mix allows any count from 1 and treats warnings as advice only', () => {
    expect(diceGate('mix', '4', false)).toMatchObject({ ok: true, tooFew: true, needsOverride: false })
    const g = diceGate('mix', fake, false)
    expect(g.ok).toBe(true)
    expect(g.warnings.length).toBeGreaterThan(0)
    expect(g.needsOverride).toBe(false)
    expect(diceMnemonic('mix', '4', false).split(' ')).toHaveLength(24)
  })

  it('no rolls at all makes no key in either mode', () => {
    expect(diceGate('mix', '', false).ok).toBe(false)
    expect(diceGate('diceOnly', '', true).ok).toBe(false)
  })

  it('an error never carries the rolls (errors reach the screen)', () => {
    for (const [mode, rolls] of [['diceOnly', clean.slice(0, 50)], ['diceOnly', fake]] as const) {
      try {
        diceMnemonic(mode, rolls, false)
        expect.unreachable()
      } catch (e) {
        expect((e as Error).message).not.toContain(rolls.slice(0, 12))
      }
    }
  })
})

/*
  🚨 Rolls are seed material. There is no DOM in this repo's tests (LLM_CONTEXT §9), so the
  lifetime of the rolls in the UI is pinned by source, the way seed-hidden.test.ts pins the word
  grid: the rolls live only in the dice window's own React state (gone when it unmounts), that
  window is guarded and drops them as an iOS app leaves, locking unmounts the whole Keys screen,
  and nothing writes them anywhere.
*/
describe('🚨 the rolls never outlive the flow (source)', () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
  const KEYS = read('src/screens/KeysScreen.tsx')
  const STORE = read('src/lib/keystore.tsx')
  const LIB = read('src/lib/dice-entropy.ts')
  const between = (a: string, b: string) => KEYS.slice(KEYS.indexOf(a), KEYS.indexOf(b))
  const MODAL = between('function DiceKeyModal(', 'function SeedWords(')

  it('the dice window keeps the rolls in its own state, guarded, and clears them as an iOS app leaves', () => {
    expect(MODAL).toMatch(/const \[rolls, setRolls\] = useState\(''\)/)
    expect(MODAL).toMatch(/useSeedScreenGuard\(\(\) => update\(''\)\)/)
  })

  it('every change to the rolls, and every mode switch, takes the override back', () => {
    // One path changes the rolls (typing, taps, undo, clear, the iOS guard), and it resets the override.
    expect(MODAL).toMatch(/function update\(next: string\) \{\s*setRolls\(next\)\s*setOverride\(false\)\s*\}/)
    expect(MODAL.match(/setRolls\(/g)?.length).toBe(1)
    expect(MODAL).toMatch(/setMode\(m\)\s*setOverride\(false\)/)
  })

  it('only a dice-only key carries its rolls on to the "check these words" step', () => {
    expect(KEYS).toMatch(/setReveal\(\{ entry: created, rolls: mode === 'diceOnly' \? rolls : undefined \}\)/)
    expect(KEYS.match(/rolls: mode ===/g)?.length).toBe(1)
  })

  it('the roll field has no autocomplete, autocorrect or spellcheck', () => {
    const at = MODAL.lastIndexOf('<Input', MODAL.indexOf('value={rolls}'))
    const input = MODAL.slice(at, MODAL.indexOf('/>', at))
    expect(input).toMatch(/value=\{rolls\}/)
    expect(input).toMatch(/autoComplete="off"/)
    expect(input).toMatch(/autoCorrect="off"/)
    expect(input).toMatch(/autoCapitalize="off"/)
    expect(input).toMatch(/spellCheck=\{false\}/)
  })

  it('the "check these words" rolls live only while the backup window is open', () => {
    // Held with the entry being shown, and dropped with it when that window closes or expires.
    expect(KEYS).toMatch(/useState<\{ entry: KeyEntry; rolls\?: string \} \| null>\(null\)/)
    expect(KEYS).toMatch(/<RevealMnemonic entry=\{reveal\.entry\} rolls=\{reveal\.rolls\} onDone=\{\(\) => setReveal\(null\)\} \/>/)
  })

  it('locking unmounts the Keys screen, so the rolls go with it', () => {
    const app = read('src/App.tsx')
    const lockedAt = app.indexOf("if (status === 'empty' || status === 'locked') {")
    expect(lockedAt).toBeGreaterThan(-1)
    expect(app.slice(lockedAt, lockedAt + 80)).toMatch(/return <UnlockScreen \/>/)
    expect(app.indexOf('<KeysScreen')).toBeGreaterThan(lockedAt)
  })

  it('the keystore turns the rolls into words and keeps only the words', () => {
    const fn = STORE.slice(STORE.indexOf('const createKeyFromDice'), STORE.indexOf('const importKey'))
    expect(fn).toMatch(/diceMnemonic\(mode, rolls, override\)/)
    expect(fn).toMatch(/addEntry\(label, m, network\)/)
  })

  it('nothing writes the rolls to storage or a log', () => {
    for (const src of [MODAL, LIB]) {
      expect(src).not.toMatch(/localStorage|sessionStorage|indexedDB|console\./)
    }
  })
})
