import { sha256 } from '@noble/hashes/sha2'
import { randomBytes } from '@noble/hashes/utils'
import { entropyToMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english'

/*
  🎲 DICE-ROLL ENTROPY for a new key (gates 7e, user 27 Nov 2026). An optional path beside the
  plain "Create key", which stays the default and stays byte-identical (`generateKey()` in
  key.ts, pinned by entropy.test.ts). Pinned here by dice-entropy.test.ts.

  Two modes:
   - MIX (default): entropy = osRandom32 XOR SHA-256(rolls). The OS bytes come from the same
     source as a plain key (@noble/hashes randomBytes → crypto.getRandomValues). For fixed rolls
     the map from OS bytes to seed is one-to-one, so the seed is never weaker than a plain key
     however bad the rolls are. If the OS source throws, creation FAILS; there is no dice-only
     fallback. The words can NOT be made again from the rolls alone.
   - DICE ONLY (explicit opt-in): entropy = SHA-256 of the rolls as ASCII digits 1-6, nothing
     between them, no newline. The method Coldcard, SeedSigner and bitcoiner.guide use, so the
     words can be checked on another tool. Every bit of the key comes from the dice, which is why
     the checks below BLOCK this mode (with an explicit override) instead of only advising.

  🚨 Rolls are seed material. Nothing here stores, logs or returns them in an error message.
*/

/** 99 rolls of a six-sided die is 99 × log2(6) ≈ 255.9 bits, the 256 a 24-word phrase holds. */
export const DICE_ROLLS_FOR_24_WORDS = 99

/**
 * The input is capped at 99 rolls: that is all 24 words can hold, and it is the count SeedSigner
 * takes for 24 words (Coldcard takes 99 or more), so a dice-only key checks on both.
 */
export const MAX_ROLLS = DICE_ROLLS_FOR_24_WORDS

export type DiceMode = 'mix' | 'diceOnly'

/*
  The phrase typed on the advanced-user warning before every dice key (user, 2026-11-28). English
  in every language, the way RestoreScreen asks for REPLACE, so the label is the shared
  "Type {{word}} to continue". Case does not matter and spaces around it are ignored.
*/
export const DICE_CONFIRM_PHRASE = 'I UNDERSTAND'

/** True once the typed text is the confirm phrase. */
export function diceConfirmTyped(typed: string): boolean {
  return typed.trim().toUpperCase() === DICE_CONFIRM_PHRASE
}

// ---- input -------------------------------------------------------------------

/** Typed or pasted text → rolls: keeps the digits 1-6 in order, ignores anything else, caps at 99. */
export function rollsFromText(text: string): string {
  return text.replace(/[^1-6]/g, '').slice(0, MAX_ROLLS)
}

/** One tapped face appended (ignored once the cap is reached or if it is not 1-6). */
export function addRoll(rolls: string, face: number): string {
  if (!Number.isInteger(face) || face < 1 || face > 6) return rolls
  return rollsFromText(rolls + String(face))
}

/** Undo the last roll. */
export function undoRoll(rolls: string): string {
  return rolls.slice(0, -1)
}

function assertRolls(rolls: string): void {
  // Generic message on purpose: the rolls never go into an error string (errors reach the DOM).
  if (rolls.length === 0 || !/^[1-6]+$/.test(rolls)) throw new Error('Dice rolls must be the digits 1 to 6.')
}

// ---- derivation --------------------------------------------------------------

/** SHA-256 of the rolls as ASCII digits, no separators, no newline (the standard dice method). */
export function diceOnlyEntropy(rolls: string): Uint8Array {
  assertRolls(rolls)
  const ascii = new Uint8Array(rolls.length)
  for (let i = 0; i < rolls.length; i++) ascii[i] = rolls.charCodeAt(i)
  return sha256(ascii)
}

/** Dice-only 24 words. Deterministic: the same rolls give the same words on any standard tool. */
export function diceOnlyMnemonic(rolls: string): string {
  return entropyToMnemonic(diceOnlyEntropy(rolls), wordlist)
}

/** osRandom32 XOR SHA-256(rolls). Pure, so the one-to-one property can be tested directly. */
export function mixEntropy(os: Uint8Array, rolls: string): Uint8Array {
  if (os.length !== 32) throw new Error('Expected 32 bytes of device randomness.')
  const dice = diceOnlyEntropy(rolls)
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = os[i] ^ dice[i]
  return out
}

/**
 * Mixed 24 words. Draws 32 fresh bytes from the OS source every call, with no catch: if
 * crypto.getRandomValues throws, so does this, and no key is made.
 */
export function mixedMnemonic(rolls: string): string {
  const os = randomBytes(32)
  // All zero would make this the dice-only key. A working source never returns that (2^-256),
  // so it can only mean a broken one.
  if (os.every((b) => b === 0)) throw new Error('This device gave no randomness, so no key was made.')
  return entropyToMnemonic(mixEntropy(os, rolls), wordlist)
}

// ---- checks on the rolls -------------------------------------------------------

/*
  No check can prove rolls are real: every sequence of 99 rolls is exactly as likely as any
  other. These catch the OBVIOUS fakes (a lazy typist, a pattern, a die that was never rolled)
  and are tuned so honest rolls trip one rarely. Measured over 50,000 seeded random 99-roll
  sequences in dice-entropy.test.ts (target ≤ 1% for the union of all checks; measured 0.53% on
  2026-11-28: long run 0.20%, lopsided 0.27%, counting 0.06%, block and sticky 0):
   - run of one face ≥ 7            P(honest) ≈ 0.2%   (a run of 6 alone is ≈ 1%)
   - counting up or down ≥ 8 rolls  ≈ 0.07% (each step +1 or each step -1, 6 wraps to 1)
   - a block of 2 to 50 repeating   the whole string matches itself shifted by the block length
                                     at ≥ 75% of positions (honest ≈ 1/6); negligible. Up to half
                                     the rolls, so 50 rolls pasted twice is caught
   - sticky                         a roll equals the one before it at ≥ 50% of positions (honest
                                     ≈ 1/6), e.g. 111111222222...; negligible
   - lopsided faces                 chi-square, 5 degrees of freedom, > 18.39 (p = 0.0025), or a
                                     face that never appears from 60 rolls (6·(5/6)^99 ≈ 9e-8);
                                     chi-square from 30 rolls
*/
export const LONG_RUN_MIN = 7
export const SEQUENCE_MIN = 8
export const REPEAT_MATCH_MIN = 0.75
export const CHI_SQUARE_MAX = 18.39
export const CHI_SQUARE_MIN_ROLLS = 30
export const STICKY_MATCH_MIN = 0.5
export const REPEAT_MIN_ROLLS = 12

export type RollWarning =
  | { kind: 'longRun'; length: number }
  | { kind: 'sequence'; length: number }
  | { kind: 'repeatedBlock'; length: number }
  | { kind: 'sticky' }
  | { kind: 'lopsided' }

function longestRun(rolls: string): number {
  let best = rolls.length > 0 ? 1 : 0
  let cur = best
  for (let i = 1; i < rolls.length; i++) {
    cur = rolls[i] === rolls[i - 1] ? cur + 1 : 1
    if (cur > best) best = cur
  }
  return best
}

/** Longest stretch counting up (each step +1) or down (each step -1), with 6 and 1 adjacent. */
function longestSequence(rolls: string): number {
  if (rolls.length < 2) return rolls.length
  let best = 1
  let cur = 1
  let prevStep = -1
  for (let i = 1; i < rolls.length; i++) {
    const step = (Number(rolls[i]) - Number(rolls[i - 1]) + 6) % 6
    if (step === 1 || step === 5) {
      cur = step === prevStep ? cur + 1 : 2
    } else {
      cur = 1
    }
    prevStep = step
    if (cur > best) best = cur
  }
  return best
}

/** Share of positions where a roll equals the one `p` places before it (honest ≈ 1/6). */
function matchShare(rolls: string, p: number): number {
  let same = 0
  for (let i = p; i < rolls.length; i++) if (rolls[i] === rolls[i - p]) same++
  return same / (rolls.length - p)
}

/**
 * Shortest block of 2 or more rolls that the whole string follows, or 0. Up to half the rolls
 * (Co-Lead review, 2026-11-28), so 50 honest rolls pasted twice is caught too; at least 6
 * comparisons, so a short tail cannot match by chance.
 */
function repeatedBlock(rolls: string): number {
  const n = rolls.length
  if (n < REPEAT_MIN_ROLLS) return 0
  for (let p = 2; p <= Math.ceil(n / 2) && n - p >= 6; p++) if (matchShare(rolls, p) >= REPEAT_MATCH_MIN) return p
  return 0
}

function lopsided(rolls: string): boolean {
  const n = rolls.length
  if (n < CHI_SQUARE_MIN_ROLLS) return false
  const counts = [0, 0, 0, 0, 0, 0]
  for (const c of rolls) counts[Number(c) - 1]++
  const expected = n / 6
  const chi = counts.reduce((s, c) => s + (c - expected) ** 2 / expected, 0)
  const missingFace = n >= 60 && counts.some((c) => c === 0)
  return chi > CHI_SQUARE_MAX || missingFace
}

/** Warnings for rolls that look made up. Too few rolls is not one of these (see diceGate). */
export function checkRolls(rolls: string): RollWarning[] {
  const out: RollWarning[] = []
  const run = longestRun(rolls)
  if (run >= LONG_RUN_MIN) out.push({ kind: 'longRun', length: run })
  const seq = longestSequence(rolls)
  if (seq >= SEQUENCE_MIN) out.push({ kind: 'sequence', length: seq })
  const block = repeatedBlock(rolls)
  if (block > 0) out.push({ kind: 'repeatedBlock', length: block })
  // Runs shorter than LONG_RUN_MIN back to back (111111222222...): reported once, and not on
  // top of a long run, which already says the same thing.
  if (run < LONG_RUN_MIN && rolls.length >= REPEAT_MIN_ROLLS && matchShare(rolls, 1) >= STICKY_MATCH_MIN) out.push({ kind: 'sticky' })
  if (lopsided(rolls)) out.push({ kind: 'lopsided' })
  return out
}

// ---- the gate ------------------------------------------------------------------

export type DiceGate = {
  /** True when a key may be made from these rolls in this mode. */
  ok: boolean
  /** Fewer than 99 rolls. Dice only refuses with no override; mix only mentions it. */
  tooFew: boolean
  warnings: RollWarning[]
  /** Dice only with warnings: the user must tick "I rolled these myself" to go on. */
  needsOverride: boolean
}

/**
 * Whether a key may be made. Mix: any count of 1 or more, and warnings are advice only (the
 * device's randomness keeps the key strong). Dice only: all 99 rolls, and any warning blocks
 * until `override` is ticked.
 */
export function diceGate(mode: DiceMode, rolls: string, override: boolean): DiceGate {
  const valid = rolls.length > 0 && /^[1-6]+$/.test(rolls)
  const tooFew = rolls.length < DICE_ROLLS_FOR_24_WORDS
  const warnings = valid ? checkRolls(rolls) : []
  if (mode === 'mix') return { ok: valid, tooFew, warnings, needsOverride: false }
  const needsOverride = !tooFew && warnings.length > 0
  return { ok: valid && !tooFew && (!needsOverride || override), tooFew, warnings, needsOverride }
}

/** The 24 words for a dice key, or a throw when the gate refuses. The only entry the UI uses. */
export function diceMnemonic(mode: DiceMode, rolls: string, override: boolean): string {
  const gate = diceGate(mode, rolls, override)
  if (!gate.ok) throw new Error(gate.tooFew && mode === 'diceOnly' ? 'Dice only needs all 99 rolls.' : 'These dice rolls cannot be used yet.')
  return mode === 'mix' ? mixedMnemonic(rolls) : diceOnlyMnemonic(rolls)
}
