/*
  Local vault descriptor backups — a plain reference cache, NOT part of the signing/keystore
  trust boundary. A vault's descriptor (and change descriptor) is PUBLIC data: xpubs +
  derivation paths + a checksum, no secrets, the same artifact the SignBit platform already
  makes downloadable from the vault page (its "exportable backup artifact").

  Why this exists: if the platform is ever unreachable, a keyholder who saved their vault's
  descriptor here can still reconstruct the vault's addresses / verify a PSBT's outputs in a
  THIRD-PARTY tool (Sparrow, etc.) using only this public descriptor + their own key — no
  platform involvement needed. Descriptors reach this cache two ways: pasted/imported from the
  platform's own backup file, or BUILT from scratch offline by lib/build-descriptor.ts (which
  needs every keyholder's pubkey, including the platform's). Either way this module only
  stores them — it derives nothing itself.

  Stored in localStorage (like activity.ts's settings/log) — public data, no encryption needed.
  This file also holds the offline builder's DRAFT (bottom) — work in progress, deliberately
  NOT the same thing as a saved backup; see that section's comment.
*/

import { assertCanAddVault } from './limits.js'
import { VAULT_SIZES, changeDescriptorFor, vaultSizeFor } from './build-descriptor.js'

const STORE_KEY = 'signbit.vaults'
const DRAFT_KEY = 'signbit.vault-draft'

/**
 * Cosigner names for a saved vault, keyed by 8-hex master FINGERPRINT (lowercase).
 *
 * ⚠️ KEYED BY FINGERPRINT, NEVER BY POSITION. The offline builder runs its keys through
 * canonicalKeyOrder() before building, so "the first key I typed" is NOT "the first key in
 * the descriptor" — an index-keyed map would silently attach Alice's name to Bob's key. The
 * fingerprint is the one identifier that survives that sort, and it is already printed in
 * every key expression, so a name can always be matched back to the descriptor it belongs to.
 *
 * Optional and always degradable: a vault with no map (every backup saved before this, and
 * every pasted descriptor) renders exactly as it did before, as "Signer N".
 */
export type VaultKeyLabels = Record<string, string>

export type VaultBackup = {
  id: string
  label: string
  descriptor: string
  changeDescriptor?: string
  savedAt: string // ISO timestamp
  /** Cosigner names by master fingerprint — see VaultKeyLabels. Display only: nothing about
   *  signing, derivation or verification reads this, so a wrong or missing name is cosmetic. */
  keyLabels?: VaultKeyLabels
  /** Last-viewed branch/index in the Derive Address panel — purely a UX convenience
   *  (resume where you left off), not security-relevant; safe to lose/reset. */
  lastDerived?: { branch: 'receive' | 'change'; index: number }
}

/**
 * Coerce an untrusted keyLabels map into shape: lowercase 8-hex keys, non-empty string
 * values, trimmed. Returns undefined when nothing usable survives, so an absent map and an
 * empty one are the same thing downstream.
 *
 * Used on BOTH read paths (localStorage and the restored backup file), because both carry
 * JSON written by an older build or a hand-edit — the same reason normalizePayload is
 * defensive about everything else.
 */
export function normalizeKeyLabels(input: unknown): VaultKeyLabels | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const out: VaultKeyLabels = {}
  for (const [fp, name] of Object.entries(input as Record<string, unknown>)) {
    if (typeof name !== 'string') continue
    const key = fp.trim().toLowerCase()
    const value = name.trim()
    if (!/^[0-9a-f]{8}$/.test(key) || !value) continue
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Longest vault label we will store. Sized as "a person will retype this to confirm a delete",
 * not as a storage budget — see `safeVaultLabel`.
 */
const MAX_LABEL_LEN = 120

/**
 * Clean a vault label into something a human can actually TYPE.
 *
 * 🚨 **THE LABEL IS THE DELETE CONFIRMATION.** `VaultsScreen` gates removal on
 * `typed.trim().toLowerCase() === entry.label.trim().toLowerCase()` — so a label the confirm
 * box cannot reproduce makes the entry PERMANENTLY UNDELETABLE, on a device people keep for
 * years, sitting on the screen they must read correctly before they sign.
 *
 * ⚠️ **AND THE LABEL COMES FROM A FILE.** `parseVaultBackupFile` reads it off a `# Label:` line
 * in whatever the user picked from the dialog, and this used to store it verbatim, trimmed and
 * nothing else. Three ways that goes wrong, found by the 2026-09-18 untrusted-file pass:
 *   - an EMBEDDED NEWLINE — the confirm field is a single-line `<Input>`, so it cannot be typed
 *     at all, however short and innocent the label looks on the card;
 *   - a CONTROL CHARACTER — invisible on screen and unreachable from a keyboard;
 *   - a 100 KB label, which nobody will retype and which drags through every render.
 * None of it needs an attacker; a mangled export does it. Same failure family as the platform's
 * `lib/safe-text.ts`, and the same remedy — clean at the BOUNDARY, not at each use.
 *
 * ⚠️ **ORDER MATTERS: strip, then trim, then bound.** Trimming first would leave a control
 * character stranded mid-string, and bounding first could cut a label to whitespace.
 *
 * ⚠️ Deliberately NOT a character allow-list. Accents, CJK, emoji and punctuation are all
 * perfectly typeable and are what real people name things; only what cannot be typed is removed.
 */
export function safeVaultLabel(label: string): string {
  // eslint-disable-next-line no-control-regex
  return label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_LABEL_LEN).trim()
}

/**
 * A local, per-entry id. Random, never derived from content.
 *
 * ⚠️ THE FALLBACK MUST NOT BE A BARE TIMESTAMP. `crypto.randomUUID` needs a SECURE CONTEXT,
 * so it is absent over a plain-HTTP dev/LAN origin — and the old fallback, `String(Date.now())`,
 * gives two entries saved in the same millisecond the SAME id. Removal filters by id, so a
 * single delete then removed BOTH of them. The random suffix makes that collision
 * vanishingly unlikely; `removeVaultBackup` deleting exactly one row is the real guard.
 */
function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Heal rows written by older builds, in memory, on every read.
 *
 * ⚠️ It REPAIRS, and must never DROP a row. Two entries sharing a descriptor are a
 * legitimate duplicate the user asked for (see addVaultBackup); the thing that was genuinely
 * broken is a shared ID, which `newId`'s old timestamp fallback produced for two vaults saved
 * in the same millisecond and which made ONE delete remove BOTH. Regenerating the collided id
 * makes every row independently addressable, which is what removal actually needs. Collapsing
 * rows here instead would silently destroy a vault nobody asked to remove.
 *
 * ⚠️ The LABEL is healed on the same principle and for a related reason: removal is confirmed
 * by TYPING the label, so a label carrying a newline or a control character is a row that can
 * never be deleted. Both defects make a vault unremovable; both therefore have to be fixed for
 * data ALREADY WRITTEN, which only a read-path heal can reach. See safeVaultLabel.
 *
 * Read-only: it does not write back. The healed shape is persisted the next time anything
 * calls writeVaultBackups, so a read can never mutate storage as a side effect.
 */
function healEntries(list: VaultBackup[]): VaultBackup[] {
  const out: VaultBackup[] = []
  const seenIds = new Set<string>()
  for (const v of list) {
    if (!v || typeof v !== 'object' || typeof v.descriptor !== 'string') continue
    const entry = v.keyLabels !== undefined ? { ...v, keyLabels: normalizeKeyLabels(v.keyLabels) } : { ...v }
    // Heal the LABEL too, for the same reason ids are healed here rather than only on the add
    // path: the app-backup restore writes rows wholesale via writeVaultBackups, and a row
    // already in storage predates any guard. An untypeable label is an undeletable vault —
    // see safeVaultLabel.
    if (typeof entry.label === 'string') entry.label = safeVaultLabel(entry.label) || 'Vault'
    if (!entry.id || seenIds.has(entry.id)) entry.id = newId()
    seenIds.add(entry.id)
    out.push(entry)
  }
  return out
}

export function readVaultBackups(): VaultBackup[] {
  try {
    const raw = localStorage.getItem(STORE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    // Everything here is JSON from a previous build or a hand-edit, so it is untrusted input
    // rather than a VaultBackup[] — shape-check and heal before any caller sees it.
    return healEntries(parsed as VaultBackup[])
  } catch {
    return []
  }
}

/** Replace the whole saved-backup list. Exported for the app-backup restore path
 *  (lib/backup.ts), which writes the vault cache wholesale; normal editing goes through the
 *  add/remove helpers below. */
export function writeVaultBackups(entries: VaultBackup[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(entries))
  } catch {
    // ignore — non-critical local cache
  }
}

/**
 * Find a saved backup by its DESCRIPTOR, which is this cache's real identity — never the
 * local random `id`, which is regenerated on every add and so says nothing about whether
 * two entries describe the same vault. Same rule as lib/backup-diff.ts, and for the same
 * reason: an id-based comparison reports two entries where the user made one.
 */
export function findVaultBackupByDescriptor(descriptor: string, entries = readVaultBackups()): VaultBackup | undefined {
  const needle = descriptor.trim()
  if (!needle) return undefined
  return entries.find((v) => v.descriptor === needle)
}

/**
 * Make a label unique within the cache by appending " (2)", " (3)", … as needed.
 *
 * ⚠️ Two cards showing the same name is the failure this prevents, and it is not cosmetic:
 * the remove modal asks the user to TYPE THE LABEL to confirm, so two identically-named
 * vaults make that confirmation unable to distinguish what is about to be deleted. Suffixing
 * at save time means every card in the list is nameable out loud. The user can rename freely
 * afterwards (renameVaultBackup does NOT re-uniquify — a deliberate rename is their call).
 */
export function uniqueVaultLabel(desired: string, existing: VaultBackup[]): string {
  const base = desired.trim() || 'Vault'
  const taken = new Set(existing.map((v) => v.label))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base} (${n})`
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * Save a vault descriptor into the cache. ALWAYS adds a row.
 *
 * ⚠️ Saving the same descriptor twice DOES create a second entry (user decision) — this cache
 * is a plain reference list, not a set, and someone re-saving a vault means to have it there.
 * An earlier build de-duplicated on the descriptor and returned the existing entry, which read
 * as a broken save: the UI appended a card while the message said "nothing was added", and the
 * card vanished on reload. Duplicates are made TELLABLE APART by the label suffix instead of
 * being silently refused — see uniqueVaultLabel.
 *
 * ⚠️ Consequences worth knowing, none of them blocking: `backup-diff.ts` indexes vaults BY
 * DESCRIPTOR and keeps the first, so a Compare/Import shows one row for a duplicated pair; and
 * `findMatchingChangeDescriptor` (psbt-decode) may pick either copy, which is harmless because
 * identical descriptors classify change identically.
 */
export function addVaultBackup(
  label: string,
  descriptor: string,
  changeDescriptor?: string,
  keyLabels?: VaultKeyLabels,
): VaultBackup {
  const existing = readVaultBackups()
  // Capacity guard on the ADD path only. writeVaultBackups (used by the restore path) is
  // deliberately NOT guarded — see lib/limits.ts.
  assertCanAddVault(existing.length)
  const entry: VaultBackup = {
    id: newId(),
    label: uniqueVaultLabel(safeVaultLabel(label), existing),
    descriptor: descriptor.trim(),
    changeDescriptor: changeDescriptor?.trim() || undefined,
    keyLabels: normalizeKeyLabels(keyLabels),
    savedAt: new Date().toISOString(),
  }
  writeVaultBackups([...existing, entry])
  return entry
}

/**
 * Remove ONE saved vault backup — the single entry at that id, never every entry sharing it.
 *
 * ⚠️ This was a `filter(v => v.id !== id)`, which deletes EVERY match. Combined with the old
 * timestamp id fallback (see newId), two vaults saved in the same millisecond shared an id and
 * one delete silently removed both — including a vault whose descriptor was completely
 * different from the one the user confirmed. Splicing a single index makes a delete remove one
 * row no matter what is already in storage, which is the property that actually matters: the
 * id fix alone would not have healed data already written.
 */
export function removeVaultBackup(id: string, descriptor?: string): void {
  const entries = readVaultBackups()
  let i = entries.findIndex((v) => v.id === id)
  // Fall back to the DESCRIPTOR — the stable identity. A collided id is regenerated by
  // healEntries on read, so a caller holding an id from an earlier read may no longer match
  // it; without this the delete would silently do nothing. The descriptor never changes.
  if (i === -1 && descriptor) {
    const needle = descriptor.trim()
    i = entries.findIndex((v) => v.descriptor === needle)
  }
  if (i === -1) return
  writeVaultBackups([...entries.slice(0, i), ...entries.slice(i + 1)])
}

/**
 * Rename a saved vault backup — label only; the descriptor, its change descriptor and every
 * cosigner name are untouched.
 *
 * A label is a local nickname with NO cryptographic meaning: it is not in the descriptor, it
 * never reaches a signature, and two devices may legitimately call the same vault different
 * things. So this is freely editable, unlike the descriptor itself (which is the vault's
 * identity and is replaced by remove-and-re-add, never edited in place).
 *
 * An all-whitespace name falls back to 'Vault' rather than rendering a nameless card — the
 * same default addVaultBackup applies.
 */
export function renameVaultBackup(id: string, label: string): VaultBackup {
  const entries = readVaultBackups()
  const entry = entries.find((v) => v.id === id)
  if (!entry) throw new Error('Vault backup not found')
  const updated: VaultBackup = { ...entry, label: safeVaultLabel(label) || 'Vault' }
  writeVaultBackups(entries.map((v) => (v.id === id ? updated : v)))
  return updated
}

/**
 * Set or clear ONE cosigner's name on a saved vault, keyed by fingerprint.
 *
 * ⚠️ Deliberately EDITABLE, unlike addVaultBackup's add-only rule for the same field. The two
 * are not in conflict: add-only governs an automatic path (a repeat save must never silently
 * rewrite names), whereas this is a person deliberately correcting one. A typo'd cosigner name
 * with no way to fix it is exactly the dead-end the builder's labels already were.
 *
 * Clearing (an empty name) REMOVES the entry rather than storing an empty string, so a cleared
 * name falls back to "Signer N" instead of rendering blank. An unknown fingerprint is a no-op
 * — names are matched to the descriptor's keys, so there is nothing to attach it to.
 */
export function setVaultKeyLabel(id: string, fingerprint: string, name: string): VaultBackup {
  const entries = readVaultBackups()
  const entry = entries.find((v) => v.id === id)
  if (!entry) throw new Error('Vault backup not found')
  const fp = fingerprint.trim().toLowerCase()
  if (!/^[0-9a-f]{8}$/.test(fp)) throw new Error('Fingerprint must be 8 hex characters')
  const next = { ...(entry.keyLabels ?? {}) }
  const value = name.trim()
  if (value) next[fp] = value
  else delete next[fp]
  const updated: VaultBackup = { ...entry, keyLabels: Object.keys(next).length > 0 ? next : undefined }
  writeVaultBackups(entries.map((v) => (v.id === id ? updated : v)))
  return updated
}

/** Persist the last-viewed derive-address branch/index for this vault backup — a
 *  quiet UX convenience, not user-facing data (no confirmation/error surface needed). */
export function saveLastDerived(id: string, branch: 'receive' | 'change', index: number): void {
  const entries = readVaultBackups()
  writeVaultBackups(entries.map((v) => (v.id === id ? { ...v, lastDerived: { branch, index } } : v)))
}

/**
 * ADD-ONLY: fills in a change descriptor on an existing saved vault that doesn't have one
 * yet (e.g. saved before the platform's vault page exposed it, or the user only pasted the receive
 * descriptor at the time). Deliberately refuses to overwrite an existing changeDescriptor —
 * if the user needs to REPLACE one, they remove the entry and add it again, so there's no
 * path to silently swap in a wrong/mismatched descriptor over one that was already verified.
 * Returns the updated entry, or throws if the id isn't found or already has one set.
 */
export function addMissingChangeDescriptor(id: string, changeDescriptor: string): VaultBackup {
  const entries = readVaultBackups()
  const entry = entries.find((v) => v.id === id)
  if (!entry) throw new Error('Vault backup not found')
  if (entry.changeDescriptor) throw new Error('This backup already has a change descriptor. Remove it and add it again to replace it.')
  const updated: VaultBackup = { ...entry, changeDescriptor: changeDescriptor.trim() || undefined }
  writeVaultBackups(entries.map((v) => (v.id === id ? updated : v)))
  return updated
}

/*
  ── The offline builder's DRAFT ──────────────────────────────────────────────────────────
  Work-in-progress state for the offline vault builder: the keys typed in so far, the
  threshold, the label, and the descriptor last built from them.

  Why this is persisted rather than held in the screen's own state: building a vault offline
  means reading every keyholder's extended public key out loud and typing them in one at a
  time — minutes of transcription that, before this, was discarded by anything that unmounted
  the screen (a tab switch remounts it; see the Shell note in LLM_CONTEXT.md §5) and by every
  app restart. Losing it is silent and total, and the only recovery is to ask everyone in the
  room to read their key out again.

  ⚠️ THIS IS NOT THE SAVED-VAULT CACHE, and the two must not be conflated. A draft is
  unfinished input that no one has vouched for; a VaultBackup is a vault the user confirmed.
  Auto-promoting a draft the moment it builds a VALID descriptor would be wrong. Before the
  fixed sizes, `filled >= 2` was the builder's only floor, so two keys entered out of an intended
  three built a perfectly valid 2-of-2 for a vault nobody is a member of; the sizes close that
  case, but keys that parse are still not keys the room has checked. Such an entry would then
  sit in the cache the recovery path depends on, and psbt-decode's change classification would
  match against it. A plausible-but-wrong cached vault is worse than a lost draft — the same
  reasoning as never rendering a fabricated date instead of "not known". So the draft removes
  the COST of the explicit save without removing the save itself.

  Public data only (extended PUBLIC keys + fingerprints), so localStorage alongside the cache
  is right; no key material can reach here. Cleared when the draft is saved or discarded.
*/
export type VaultDraftKey = { id: string; xpub: string; fingerprint: string; label: string }

export type VaultDraft = {
  label: string
  threshold: number
  keys: VaultDraftKey[]
  /** The descriptor pair last built from these keys, if the user has built one. Dropped
   *  whenever a key changes, so a stale descriptor can never outlive the keys it came from. */
  built?: { receive: string; change: string }
  savedAt: string
}

/** True when a draft holds anything worth restoring — any typed key field, or a label.
 *  An untouched form is not a draft; persisting one would resurrect empty rows forever. */
export function isDraftWorthKeeping(draft: VaultDraft): boolean {
  if (draft.label.trim()) return true
  return draft.keys.some((k) => k.xpub.trim() || k.fingerprint.trim() || k.label.trim())
}

export function readVaultDraft(): VaultDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as VaultDraft
    // Shape-check before trusting it: this is JSON written by a PREVIOUS version of the app,
    // so the stored object carries whatever shape the draft had then, not the type here.
    // A malformed draft is discarded rather than rendered with holes.
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.keys)) return null
    const keys = parsed.keys
      .filter((k) => k && typeof k === 'object')
      .map((k) => ({
        id: typeof k.id === 'string' && k.id ? k.id : newId(),
        xpub: typeof k.xpub === 'string' ? k.xpub : '',
        fingerprint: typeof k.fingerprint === 'string' ? k.fingerprint : '',
        label: typeof k.label === 'string' ? k.label : '',
      }))
    if (keys.length === 0) return null
    return {
      label: typeof parsed.label === 'string' ? parsed.label : '',
      threshold: Number.isFinite(parsed.threshold) && parsed.threshold > 0 ? Math.floor(parsed.threshold) : 2,
      keys,
      built:
        parsed.built && typeof parsed.built.receive === 'string' && typeof parsed.built.change === 'string'
          ? { receive: parsed.built.receive, change: parsed.built.change }
          : undefined,
      savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date().toISOString(),
    }
  } catch {
    return null
  }
}

/** Persist the in-progress build. Writing an untouched draft CLEARS instead, so emptying the
 *  form is a real discard rather than leaving yesterday's draft to reappear. */
export function writeVaultDraft(draft: Omit<VaultDraft, 'savedAt'>): void {
  try {
    const full: VaultDraft = { ...draft, savedAt: new Date().toISOString() }
    if (!isDraftWorthKeeping(full)) {
      localStorage.removeItem(DRAFT_KEY)
      return
    }
    localStorage.setItem(DRAFT_KEY, JSON.stringify(full))
  } catch {
    // ignore — a draft that fails to persist must never block the build itself
  }
}

/** True when a builder row holds anything at all (a key, a fingerprint or a name). */
export function draftRowInUse(k: VaultDraftKey): boolean {
  return !!(k.xpub.trim() || k.fingerprint.trim() || k.label.trim())
}

/**
 * Fit builder rows to `n` slots (a size from `VAULT_SIZES`): every row in use is kept, in
 * order, and empty rows are kept or added only to make up the number. Never drops a row in use;
 * the form disables any size smaller than the rows in use, so the caller never asks it to.
 */
export function fitRowsToSize(rows: VaultDraftKey[], n: number): VaultDraftKey[] {
  let spareEmpties = n - rows.filter(draftRowInUse).length
  const out = rows.filter((r) => draftRowInUse(r) || spareEmpties-- > 0)
  while (out.length < n) out.push({ id: newId(), xpub: '', fingerprint: '', label: '' })
  return out
}

/**
 * A stored draft as the fixed-size builder shows it: its size, its rows fitted to that size,
 * and whether the size had to change. Drafts saved before the fixed list (any threshold, any
 * number of rows) land in the smallest listed size with room for every row in use, so no
 * transcribed key is lost on the way in (`vaultSizeFor`).
 */
export function fitDraftToVaultSize(draft: Pick<VaultDraft, 'threshold' | 'keys'>): {
  m: number
  n: number
  keys: VaultDraftKey[]
  resized: boolean
} {
  const exact = VAULT_SIZES.find((s) => s.m === draft.threshold && s.n === draft.keys.length)
  if (exact) return { m: exact.m, n: exact.n, keys: draft.keys, resized: false }
  const inUse = draft.keys.filter(draftRowInUse).slice(0, VAULT_SIZES[VAULT_SIZES.length - 1].n)
  const size = vaultSizeFor(draft.threshold, inUse.length)
  return { m: size.m, n: size.n, keys: fitRowsToSize(inUse, size.n), resized: true }
}

export function clearVaultDraft(): void {
  try {
    localStorage.removeItem(DRAFT_KEY)
  } catch {
    // ignore — non-critical local cache
  }
}

/*
  Parse the SignBit platform's downloadable vault backup file — a plain .txt with `#`-prefixed
  comment lines (label/policy/network), a blank line, the descriptor, and a trailing blank line
  (the format the platform's vault page emits). We only need the label (for
  display) and the descriptor itself; the policy/network comments are informational.
  Falls back to treating the whole trimmed text as a bare descriptor if it doesn't match the
  commented format (e.g. the user just pasted the descriptor line on its own).

  ⚠️ A file may carry BOTH branches (receive then change). They are told apart by the key
  expressions' chain element — `/0/*` is receive, `/1/*` is change — never by line order,
  because a file holding only the change branch would otherwise be imported as the receive
  descriptor and every address derived from it would be wrong. A second line that is neither
  is ignored rather than guessed at.

  📄 SINCE 0.6.7 (gate 7e) the file this app and the platform WRITE has ONE descriptor line, so
  BlueWallet can import it, and states the change branch as a `# Change checksum:` comment:

      # SignBit vault backup
      # Label: Family
      # Policy: 2-of-3
      # Network: mainnet
      # Keep this safe. It is required to recover funds.

      wsh(sortedmulti(2,[…]xpub…/0/*,…))#receivesum

      # The change descriptor is the line above with /1/* in place of /0/*.
      # Change checksum: changesum

  🔎 Why a checksum and not the change descriptor itself: BlueWallet's `MultisigHDWallet.setSecret`
  (class/wallets/multisig-hd-wallet.ts at f6c5721eaa7ffd763c321aca4b25ade66577107f) treats the
  WHOLE text as the descriptor (L658-L660,
  https://github.com/BlueWallet/BlueWallet/blob/f6c5721eaa7ffd763c321aca4b25ade66577107f/class/wallets/multisig-hd-wallet.ts#L658-L660),
  splits everything after the first `sortedmulti(` on commas and adds every `[…]` piece as a
  cosigner (L672-L695,
  https://github.com/BlueWallet/BlueWallet/blob/f6c5721eaa7ffd763c321aca4b25ade66577107f/class/wallets/multisig-hd-wallet.ts#L672-L695),
  and `addCosigner` throws "Duplicate fingerprint" on a fingerprint it already has (L277-L280,
  https://github.com/BlueWallet/BlueWallet/blob/f6c5721eaa7ffd763c321aca4b25ade66577107f/class/wallets/multisig-hd-wallet.ts#L277-L280).
  A second descriptor fails there whether or not it sits behind a `#`. So nothing after the
  receive line may hold `[`, `]` or a comma, and nothing before it may hold `sortedmulti(`
  (`fileLabel` defuses that in the label, along with `sh(wsh(` and the other script wrappers
  BlueWallet reads the script type from on the whole file, L664-L670, and a label starting `xpub`/`ypub`/`zpub`/`Ypub`/`Zpub`,
  which BlueWallet's Coldcard text loop, L601-L653, would add as a cosigner).
  `bluewallet-file.test.ts` runs a port of that code.
  ⚠️ BlueWallet imports MAINNET only (`isXpubString`, L433-L435, has no `tpub`).

  🔒 The comment is untrusted input. `readVaultInput` rebuilds the change descriptor from the
  receive line plus the comment's checksum and runs it through every check a pasted change line
  gets (checksum, `keySetProblem`, `changeDescriptorBelongsTo`), so a forged checksum is refused
  and the keys can only be the receive line's own. A file stating the change branch twice must
  state it the same way. Older two-line files read as before, and 0.6.6 reads the new file by
  deriving the change branch itself. The platform's `src/lib/vault-backup-file.ts` writes the
  same bytes; both repos pin one golden file.
*/
function descriptorChain(descriptor: string): 0 | 1 | null {
  const chains = new Set([...descriptor.matchAll(/\/([01])\/\*/g)].map((m) => m[1]))
  if (chains.size !== 1) return null
  return chains.has('0') ? 0 : 1
}

const CHANGE_CHECKSUM_LINE = /^#\s*Change checksum:(.*)$/i
/** A descriptor checksum: 8 characters of the bech32 character set (BIP-380). */
export const DESCRIPTOR_CHECKSUM_RE = /^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{8}$/

export function parseVaultBackupFile(text: string): {
  label: string
  descriptor: string
  changeDescriptor?: string
  /** The `# Change checksum:` comment's value, as written. Two DIFFERENT values come back
   *  joined with a comma, which is never a valid checksum, so the reader refuses the file. */
  changeChecksum?: string
} {
  const lines = text.split('\n').map((l) => l.trim())
  const labelLine = lines.find((l) => l.startsWith('# Label:'))
  const label = labelLine?.slice('# Label:'.length).trim() || ''
  const sums = [
    ...new Set(
      lines.flatMap((l) => {
        const m = CHANGE_CHECKSUM_LINE.exec(l)
        return m ? [(m[1] ?? '').trim()] : []
      }),
    ),
  ]
  const checksum = sums.length ? { changeChecksum: sums.join(',') } : {}
  const candidates = lines.filter((l) => l && !l.startsWith('#'))
  if (candidates.length === 0) return { label, descriptor: text.trim(), ...checksum }

  const receive = candidates.find((l) => descriptorChain(l) === 0)
  const change = candidates.find((l) => descriptorChain(l) === 1)
  // With no identifiable receive branch, keep the old behaviour: the first non-comment line
  // is the descriptor. That covers a hand-pasted or non-standard descriptor.
  return { label, descriptor: receive ?? candidates[0], changeDescriptor: receive ? change : undefined, ...checksum }
}

/** Split `body#checksum` at its LAST `#`; checksum is '' when there is none. */
function splitChecksum(descriptor: string): { body: string; checksum: string } {
  const d = descriptor.trim()
  const i = d.lastIndexOf('#')
  return i === -1 ? { body: d, checksum: '' } : { body: d.slice(0, i), checksum: d.slice(i + 1) }
}

/**
 * The change descriptor's checksum when it is exactly the receive one with `/1/*` in place of
 * `/0/*` (everything SignBit and this app build); null for any other pair, which the file then
 * carries in full on its own line, the pre-0.6.7 layout, so a stored change is never lost.
 */
export function siblingChangeChecksum(receive: string, change: string): string | null {
  const r = splitChecksum(receive)
  const c = splitChecksum(change)
  if (!r.checksum || !DESCRIPTOR_CHECKSUM_RE.test(c.checksum)) return null
  const chains = [...r.body.matchAll(/\/(\d+)\/\*/g)].map((m) => m[1])
  if (chains.length === 0 || chains.some((x) => x !== '0')) return null
  return r.body.replace(/\/0\/\*/g, '/1/*') === c.body ? c.checksum : null
}

/**
 * The label as the file carries it: `safeVaultLabel` (no newline can split the `# Label:` line),
 * then defused for BlueWallet: every script wrapper its parser keys on (`sortedmulti(`,
 * `multi(`, `wsh(`, `sh(`, `tr(`, any case) gets a space before the `(`, so its descriptor
 * branch neither starts reading cosigners from the label nor takes `sh(wsh(` in it for the
 * script type (L664-L670, a silent switch to P2SH-P2WSH), and a leading `xpub`/`ypub`/`zpub`/`Ypub`/`Zpub` so its
 * Coldcard text loop (L601-L653, `key: value` with an xpub-looking value becomes a cosigner)
 * does not take the label for a key. The platform's `fileLabel` is the same rule.
 */
export function fileLabel(label: string): string {
  const defused = safeVaultLabel(label).replace(/(sortedmulti|multi|wsh|sh|tr)\(/gi, '$1 (')
  return /^(xpub|ypub|zpub|Ypub|Zpub)/.test(defused) ? `Vault ${defused}` : defused
}

/**
 * Write a saved vault as a backup FILE in the platform's own `.txt` layout, so the file
 * round-trips through `parseVaultBackupFile` here, opens in the platform's importer and in
 * BlueWallet, and is byte-for-byte the one downloaded from the vault page. Lets a keyholder
 * put an offline-built vault on a USB stick, or hand it to the other keyholders, without
 * copying text by hand.
 *
 * ⚠️ The policy line is written only when the descriptor's shape says what it is: never a
 * guessed m/n. A change branch that is not the receive line's `/1/*` sibling keeps the old
 * two-line layout (see above), and with no change stored the sibling is worked out the same
 * way the paste form does (`changeDescriptorFor`).
 */
export function formatVaultBackupFile(entry: Pick<VaultBackup, 'label' | 'descriptor' | 'changeDescriptor'>): string {
  const summary = parseDescriptorSummary(entry.descriptor)
  const receive = entry.descriptor.trim()
  const stored = entry.changeDescriptor?.trim() ?? ''
  let change = stored
  if (!change) {
    try {
      change = changeDescriptorFor(receive) ?? ''
    } catch {
      change = ''
    }
  }
  const sibling = change ? siblingChangeChecksum(receive, change) : null
  return [
    `# SignBit vault backup`,
    `# Label: ${fileLabel(entry.label) || 'Vault'}`,
    ...(summary ? [`# Policy: ${summary.threshold}-of-${summary.total}`] : []),
    `# Network: ${sniffDescriptorNetwork(entry.descriptor)}`,
    `# Keep this safe. It is required to recover funds.`,
    ``,
    receive,
    ``,
    ...(sibling
      ? [`# The change descriptor is the line above with /1/* in place of /0/*.`, `# Change checksum: ${sibling}`, ``]
      : stored
        ? [`# Change descriptor (for classifying change vs. recipient outputs)`, ``, stored, ``]
        : []),
  ].join('\n')
}

/** A file name for that backup: `signbit-vault-<label>.txt`, safe on every OS. */
export function vaultBackupFileName(label: string): string {
  const slug = safeVaultLabel(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
  return `signbit-vault-${slug || 'vault'}.txt`
}

/*
  Human-readable summary of a wsh(sortedmulti(m,[fp/path]xpub/chain/*,...))#checksum
  descriptor (the platform's exact descriptor shape).
  Public data only (fingerprints + xpubs), so this is safe to compute and display; it never
  touches key material. Returns null if the text doesn't match the expected shape — callers
  fall back to showing the raw descriptor in that case (e.g. a hand-edited or non-standard
  descriptor pasted in by the user).
*/
export type ParsedDescriptor = {
  threshold: number
  total: number
  checksum: string
  keys: {
    fingerprint: string
    /** The FULL extended public key, kept so the UI can offer it for copying. Display uses
     *  xpubShort, but a truncated value is useless to paste into another tool, and this is
     *  public data with nothing to withhold. */
    xpub: string
    xpubShort: string
    path: string
    chain: string
  }[]
}

export function parseDescriptorSummary(descriptor: string): ParsedDescriptor | null {
  const outer = descriptor.trim().match(/^wsh\(sortedmulti\((\d+),(.+)\)\)#([a-z0-9]+)$/i)
  if (!outer) return null
  const threshold = Number(outer[1])
  const checksum = outer[3]
  const keyExprs = outer[2].split(',')
  const keys = keyExprs.map((expr) => {
    const m = expr.match(/^\[([0-9a-fA-F]{8})\/([^\]]+)\]([A-Za-z0-9]+)\/(\d+)\/\*$/)
    if (!m) return null
    const [, fingerprint, path, xpub, chain] = m
    const xpubShort = xpub.length > 16 ? `${xpub.slice(0, 8)}…${xpub.slice(-6)}` : xpub
    return { fingerprint: fingerprint.toLowerCase(), xpub, xpubShort, path, chain }
  })
  if (keys.some((k) => k === null)) return null
  return { threshold, total: keys.length, checksum, keys: keys as ParsedDescriptor['keys'] }
}

/**
 * Clear EVERY local vault store — the saved-backup cache AND the offline builder's draft.
 *
 * ⚠️ THE ONE FUNCTION THE RESET FLOW CALLS, so the two keys cannot drift apart again. Reset
 * used to clear only `signbit.vaults`, leaving `signbit.vault-draft` — every cosigner's xpub
 * and the names typed beside them — on a device the user had just been told was wiped
 * (2026-09-18 malware/next-owner pass). A draft is not key material and cannot spend, but it
 * is precisely the map an attacker wants: which xpubs belong together, under which names.
 *
 * Anything added to this module that persists vault data belongs here too.
 */
export function clearAllVaultState(): void {
  writeVaultBackups([])
  clearVaultDraft()
}

/**
 * Does this change descriptor demonstrably belong to the SAME vault as that receive
 * descriptor? Same threshold, same number of keys, and the same set of
 * `[fingerprint/path]xpub` identities — differing only in the branch index.
 *
 * 🚨 THIS CACHE IS UNAUTHENTICATED AND THE CHANGE CLASSIFICATION IS COMPUTED FROM IT.
 * `signbit.vaults` is plain JSON in localStorage, writable by any process running as the user.
 * Found by the 2026-09-18 malware-on-device pass: leave `descriptor` (the receive branch)
 * untouched so the entry still matches the PSBT being signed, and swap ONLY
 * `changeDescriptor` for one over the attacker's own keys. `findMatchingChangeDescriptor`
 * then matched on the genuine receive branch and handed psbt-decode the attacker's descriptor,
 * so an output paying the attacker rendered as "change — back to your vault". The user read
 * "79,500 comes back to me" and signed. The decode was honest and the signature was honest;
 * the lie was in the one input nobody checked. See malware-on-device.adversarial.test.ts.
 *
 * ⚠️ FAILS CLOSED, INCLUDING ON A DESCRIPTOR SHAPE IT CANNOT PARSE. A refusal costs a
 * classification — the output falls back to `recipient`, which OVERSTATES what leaves the
 * vault. That is the direction the rest of this codebase already treats as harmless
 * (psbt-decode's degraded mode, countMatchingVaults' note), and it is the only safe way to
 * round when the alternative is understating it.
 *
 * ⚠️ THE THRESHOLD IS PART OF THE IDENTITY, not an extra. A change descriptor over the vault's
 * genuine five keys but at 1-of-5 passes any key-set comparison while letting a single
 * compromised cosigner sweep every output the victim was shown as their own change.
 */
export function changeDescriptorBelongsTo(receiveDescriptor: string, changeDescriptor: string): boolean {
  const receive = parseDescriptorSummary(receiveDescriptor)
  const change = parseDescriptorSummary(changeDescriptor)
  if (!receive || !change) return false
  if (receive.threshold !== change.threshold || receive.total !== change.total) return false
  // sortedmulti reorders by pubkey, so compare as SETS, never pairwise by position.
  const identity = (k: ParsedDescriptor['keys'][number]) => `${k.fingerprint}/${k.path}/${k.xpub}`
  const theirs = new Set(change.keys.map(identity))
  return receive.keys.length === theirs.size && receive.keys.every((k) => theirs.has(identity(k)))
}

/**
 * Sniff a descriptor's network from its extended-key prefix — 'mainnet' for xpub/Ypub/Zpub,
 * else 'testnet' (tpub/Upub/Vpub is shared by testnet AND signet; this build defaults that
 * case to testnet, matching the app's own default network). Lets address
 * derivation use the descriptor's OWN network rather than trusting the app's current global
 * toggle, which may differ from whatever network this particular saved backup was made on.
 */
export function sniffDescriptorNetwork(descriptor: string): 'testnet' | 'mainnet' {
  return /\b(xpub|Ypub|Zpub)[A-Za-z0-9]+/.test(descriptor) ? 'mainnet' : 'testnet'
}
