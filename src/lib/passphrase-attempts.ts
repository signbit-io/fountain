/*
  WRONG PASSPHRASES WHILE UNLOCKED — one counter for every place that re-asks for it.

  🚨 **ONE COUNT, NOT ONE PER SCREEN** (security review C8, 2026-11-28). Revealing a seed asks
  for the passphrase again and locked the app after 3 wrong tries, but the count lived inside
  the reveal window: closing and reopening it started again at 0. Backup and Change passphrase
  had no limit at all. So someone at an unattended unlocked device could guess without end,
  and every guess counted as activity that held auto-lock off. KeystoreProvider now keeps ONE
  count for all three (verifyPassphrase, changePass) and locks on the third wrong passphrase in
  a row. A correct one, an unlock or a restore starts it again.

  The rule is here, pure, so it has a behaviour test; the provider only holds the number.
*/

/** Wrong passphrases in a row, while unlocked, before the app locks. */
export const MAX_PASSPHRASE_FAILURES = 3

/** After one more wrong passphrase: the new count, and whether to lock now (the count then
 *  starts again, for the next unlock). */
export function afterWrongPassphrase(failures: number): { failures: number; lock: boolean } {
  const next = failures + 1
  return next >= MAX_PASSPHRASE_FAILURES ? { failures: 0, lock: true } : { failures: next, lock: false }
}

/** How many tries are left before the app locks. */
export function passphraseTriesLeft(failures: number): number {
  return Math.max(0, MAX_PASSPHRASE_FAILURES - failures)
}
