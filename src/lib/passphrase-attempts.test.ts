import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MAX_PASSPHRASE_FAILURES, afterWrongPassphrase, passphraseTriesLeft } from './passphrase-attempts'

/*
  🚨 ONE COUNT OF WRONG PASSPHRASES WHILE UNLOCKED (security review C8, 2026-11-28). The seed
  reveal's 3-try lock lived inside its window and started again at 0 when it closed, and Backup
  and Change passphrase had no limit, so an unattended unlocked device could be guessed at
  without end. The rule is pinned here; the wiring (one counter in KeystoreProvider, shared by
  verifyPassphrase and changePass, reset by a correct one) is pinned by source below, since this
  repo's tests run without a DOM.
*/
describe('afterWrongPassphrase', () => {
  it('locks on the third wrong passphrase in a row, and not before', () => {
    let failures = 0
    const locks: boolean[] = []
    for (let i = 0; i < MAX_PASSPHRASE_FAILURES; i++) {
      const r = afterWrongPassphrase(failures)
      failures = r.failures
      locks.push(r.lock)
    }
    expect(MAX_PASSPHRASE_FAILURES).toBe(3)
    expect(locks).toEqual([false, false, true])
    // The count starts again for the next unlock.
    expect(failures).toBe(0)
  })

  it('says how many tries are left', () => {
    expect(passphraseTriesLeft(0)).toBe(3)
    expect(passphraseTriesLeft(afterWrongPassphrase(0).failures)).toBe(2)
    expect(passphraseTriesLeft(99)).toBe(0)
  })
})

const KS = readFileSync(join(process.cwd(), 'src/lib/keystore.tsx'), 'utf8')
const KEYS = readFileSync(join(process.cwd(), 'src/screens/KeysScreen.tsx'), 'utf8')
/** From `start` to the next top-level `const` in the provider. */
function fn(src: string, start: string): string {
  const at = src.indexOf(start)
  expect(at, `${start} not found, did it get renamed?`).toBeGreaterThan(-1)
  return src.slice(at, src.indexOf('\n  const ', at + start.length))
}

describe('🚨 the provider holds the ONE count', () => {
  it('a wrong passphrase in verifyPassphrase counts, a right one starts the count again', () => {
    const body = fn(KS, 'const verifyPassphrase = useCallback(')
    expect(body).toMatch(/catch \{\s*noteWrongPassphrase\(\)\s*return false/)
    expect(body).toMatch(/failures\.current = 0\s*return true/)
  })
  it('a wrong current passphrase in changePass counts too, a failed write does not', () => {
    const body = fn(KS, 'const changePass = useCallback(')
    expect(body).toMatch(/if \(!reachedWrite\) noteWrongPassphrase\(\)/)
  })
  it('the third locks the app', () => {
    expect(fn(KS, 'const noteWrongPassphrase = useCallback(')).toMatch(/if \(next\.lock\) lock\(true\)/)
  })
  it('the seed reveal keeps no count of its own, so closing it no longer resets anything', () => {
    const modal = KEYS.slice(KEYS.indexOf('function RevealSeedModal('), KEYS.indexOf('function RemoveKeyModal('))
    expect(modal).not.toMatch(/useState\(0\)/)
    expect(modal).not.toMatch(/setAttempts/)
    // Read BEFORE verifying: locking on the third resets the count, so reading it afterwards
    // showed "3 tries left" on the closing window (fix review, 2026-11-28).
    const before = modal.indexOf('const triesBefore = passphraseTriesLeft()')
    expect(before).toBeGreaterThan(-1)
    expect(before).toBeLessThan(modal.indexOf('await verifyPassphrase(pass)'))
    expect(modal).toMatch(/const remainingAfter = triesBefore - 1\s*if \(remainingAfter <= 0\) return/)
  })
})
