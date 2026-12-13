/*
  Read whatever someone pasted or imported as a vault backup, and say what it is BEFORE it is
  saved: the receive/change pair the cache stores, the label a backup file carries, what the
  descriptor describes (size, keys, network, checksum, first address), or a problem CODE the
  Vaults screen puts into the user's language.

  PURE and public-data only: descriptors and extended PUBLIC keys. Nothing here touches the
  keystore, storage or the network. `lib/vaults.ts` still does the storing; this decides what
  is worth storing.

  Why it exists (user, 2026-11-11: "pasting/storing a descriptor ... need better UX/UI"). The
  paste form used to save any text at all, and showed nothing until after the save. So a
  descriptor with one changed character (a wrong checksum), a receive line whose change line
  belonged to another vault, or a seed-bearing private descriptor all went straight into the
  cache the recovery path depends on. A plausible-but-wrong cached vault is worse than none
  (`docs/vault-cache.md` §7, the draft's reasoning), so the form now reads first and saves
  only what reads cleanly.
*/

import * as descriptors from '@bitcoinerlab/descriptors'
import { bitcoinNetwork, type NetworkName } from './bitcoin-network.js'
import {
  PRIVATE_PREFIXES,
  changeDescriptorFor,
  deriveAddress,
  descriptorBody,
  descriptorChecksumState,
  minMajorityThreshold,
  normalizeXpub,
  splitMultipath,
  withChecksum,
} from './build-descriptor.js'
import {
  DESCRIPTOR_CHECKSUM_RE,
  changeDescriptorBelongsTo,
  parseDescriptorSummary,
  parseVaultBackupFile,
  sniffDescriptorNetwork,
  type ParsedDescriptor,
} from './vaults.js'

export type VaultInputProblem =
  /** Nothing to read. */
  | 'empty'
  /** 🚨 A private extended key anywhere in the text. The cache is plain, unencrypted storage
   *  and a descriptor never needs one, so this is refused before anything else is looked at. */
  | 'private_key'
  /** The checksum after `#` is not the one the text produces: a character was changed. */
  | 'bad_checksum'
  /** The text is not a descriptor this app can read addresses from. */
  | 'not_a_descriptor'
  /** The change descriptor given is broken (bad checksum or unreadable). */
  | 'change_invalid'
  /** The change descriptor given is valid but belongs to a DIFFERENT vault. */
  | 'change_mismatch'
  /** 🚨 Two of the keys are the SAME key (one public key, one base extended key or one master
   *  fingerprint), whatever text they are written with. See `keySetProblem`. */
  | 'duplicate_key'
  /** A key is not on the standard branch (`/0/*` receive, `/1/*` change). See `keySetProblem`. */
  | 'nonstandard_path'

export type VaultInput = {
  /** From a backup file's `# Label:` line; '' when the text carried none. */
  label: string
  /** Receive descriptor, with its checksum (added when the paste had none). */
  descriptor: string
  changeDescriptor?: string
  /** Where the change descriptor came from: given in the text, worked out from the receive
   *  one, or not available (a descriptor shape it cannot be worked out for). */
  changeSource: 'given' | 'derived' | 'none'
  /** True when the pasted descriptor had no checksum and one was added. */
  checksumAdded: boolean
  /** Size, keys and checksum, for the platform's descriptor shape; null for other shapes. */
  summary: ParsedDescriptor | null
  network: 'mainnet' | 'testnet'
  /** Receive address #0, the easiest thing to compare against another wallet. */
  firstAddress: string
  /** ⚠️ True when fewer than a majority of the keys can spend (`threshold < minMajorityThreshold`),
   *  e.g. a 1-of-3 or 2-of-5. A valid vault, so it is saved, but the preview says so: any
   *  minority of the keyholders could move the funds without the others. False for other shapes. */
  minorityThreshold: boolean
}

export type VaultInputResult = { ok: true; value: VaultInput } | { ok: false; problem: VaultInputProblem }

const SCRIPT_START = /^(wsh|sh|tr|wpkh|pkh|multi|sortedmulti)\(/

/** True when the text holds a private extended key anywhere (any SLIP-132 flavour). */
export function containsPrivateKey(text: string): boolean {
  return PRIVATE_PREFIXES.some((p) => new RegExp(`(^|[^A-Za-z0-9])${p}[1-9A-HJ-NP-Za-km-z]{20,}`).test(text))
}

/**
 * Split pasted text into its descriptor lines, the way a person pastes:
 * - a SignBit backup file (`#` comment lines, receive and maybe change), via parseVaultBackupFile;
 * - two descriptor lines (receive then change), the same way;
 * - ONE descriptor, possibly wrapped over several lines by a mail client or a PDF, which is
 *   joined back up (a descriptor contains no whitespace, so none of it can be meaningful).
 */
function splitPaste(text: string): { label: string; descriptor: string; changeDescriptor?: string; changeChecksum?: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const hasComments = lines.some((l) => l.startsWith('#'))
  const descriptorLines = lines.filter((l) => SCRIPT_START.test(l))
  if (hasComments || descriptorLines.length >= 2) {
    const parsed = parseVaultBackupFile(text.replace(/\r\n/g, '\n'))
    return { label: parsed.label, descriptor: parsed.descriptor, changeDescriptor: parsed.changeDescriptor, changeChecksum: parsed.changeChecksum }
  }
  return { label: '', descriptor: text.replace(/\s+/g, '') }
}

function networkName(descriptor: string): 'mainnet' | 'testnet' {
  return sniffDescriptorNetwork(descriptor)
}

/** Check one descriptor and return it WITH a checksum, or the problem. */
function checkOne(raw: string): { ok: true; descriptor: string; added: boolean; address: string } | { ok: false; problem: 'bad_checksum' | 'not_a_descriptor' } {
  const compact = raw.replace(/\s+/g, '')
  const state = descriptorChecksumState(compact)
  if (state === 'wrong') return { ok: false, problem: 'bad_checksum' }
  let descriptor: string
  try {
    descriptor = state === 'ok' ? compact : withChecksum(compact)
  } catch {
    return { ok: false, problem: 'not_a_descriptor' }
  }
  try {
    const address = deriveAddress(descriptor, 0, networkName(descriptor))
    return { ok: true, descriptor, added: state === 'missing', address }
  } catch {
    return { ok: false, problem: 'not_a_descriptor' }
  }
}

/**
 * What is wrong with this descriptor's keys, if anything: one key listed twice
 * ('duplicate_key'), or a key that is not on the standard branch ('nonstandard_path').
 *
 * 🚨 **A KEY COUNTS ONCE** (security review, 2026-11-28; the builder's rule, `duplicateKey` in
 * build-descriptor.ts, which only ran on the builder path). OP_CHECKMULTISIG lets one signature
 * satisfy every slot holding its pubkey, so `sortedmulti(2,[11111111/…]A,[22222222/…]A,[me]B)`
 * is spendable by A ALONE while reading as an ordinary 2-of-3 with this device's key in it. The
 * fingerprint in `[…]` is only a label the text carries, and one key can be written more than
 * one way, so different text is no proof of different keys. Refused, all of them:
 * - the same PUBLIC KEY in two slots at address 0 or 1 (a parent xpub with one more step in its
 *   path derives the same key; a fixed `A/0/1` beside `A/0/*` meets it at address 1);
 * - the same BASE extended key in two slots, whatever path follows it (`A/0/*` beside `A/2/*`);
 * - the same master fingerprint on two keys (two keys from one seed are one point of failure;
 *   the placeholder `00000000` may repeat), as the builder already refuses.
 *
 * 🚨 **ONLY THE STANDARD BRANCHES** (fix review, 2026-11-28): every key must be `…/0/*` on the
 * receive descriptor and `…/1/*` on the change one, which is what SignBit, this app's builder,
 * Sparrow and BlueWallet all write (a multipath `/<0;1>/*` is split into exactly that before it
 * gets here). Checked by deriving addresses 0 and 1 and reading each key's resolved path, so a
 * fixed index, a third branch or a hardened step cannot hide in the text.
 *
 * 🚨 **FAILS CLOSED** (Co-Lead note, 2026-11-28): a descriptor that cannot be expanded at
 * address 0 or 1 is 'nonstandard_path', never null. `checkOne` only proved address 0 derives;
 * a key that breaks at address 1 is one these checks never read, so it must not pass as clean.
 */
function keySetProblem(descriptor: string, chain: 0 | 1): 'duplicate_key' | 'nonstandard_path' | null {
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  const net = bitcoinNetwork(networkName(descriptor))
  let pathProblem = false
  for (const index of [0, 1]) {
    let keys
    try {
      keys = Object.values(new descriptors.Output({ descriptor, index, network: net }).expand().expansionMap ?? {})
    } catch {
      return 'nonstandard_path'
    }
    const pubkeys = keys.map((k) => (k.pubkey ? hex(k.pubkey) : ''))
    if (new Set(pubkeys).size !== pubkeys.length) return 'duplicate_key'
    if (index === 0) {
      const bases = keys.map((k) => k.xPub ?? '').filter(Boolean)
      if (new Set(bases).size !== bases.length) return 'duplicate_key'
      const fps = keys.map((k) => (k.masterFingerprint ? hex(k.masterFingerprint) : '')).filter((f) => f && f !== '00000000')
      if (new Set(fps).size !== fps.length) return 'duplicate_key'
    }
    if (keys.some((k) => k.keyPath !== `/${chain}/${index}`)) pathProblem = true
  }
  return pathProblem ? 'nonstandard_path' : null
}

/**
 * Read pasted or imported text (and an optional separately-pasted change descriptor).
 *
 * ⚠️ A change descriptor that does not belong to the receive one is REFUSED, not stored. The
 * Sign screen trusts this pair to say which outputs come back to the vault, and
 * `changeDescriptorBelongsTo` already fails closed there; refusing at the door means the
 * mismatch is reported where the person can fix it, instead of surfacing as "recipient" on a
 * spend months later.
 */
export function readVaultInput(text: string, changeText = ''): VaultInputResult {
  if (!text.trim()) return { ok: false, problem: 'empty' }
  if (containsPrivateKey(text) || containsPrivateKey(changeText)) return { ok: false, problem: 'private_key' }

  const pasted = splitPaste(text)
  let receiveRaw = pasted.descriptor
  let changeRaw = changeText.trim() || pasted.changeDescriptor || ''

  // A multipath descriptor carries both branches in one line.
  const multi = splitMultipath(receiveRaw)
  if (multi) {
    receiveRaw = multi.receive
    if (!changeRaw) changeRaw = multi.change
  }

  const receive = checkOne(receiveRaw)
  if (!receive.ok) return { ok: false, problem: receive.problem }
  const receiveKeys = keySetProblem(receive.descriptor, 0)
  if (receiveKeys) return { ok: false, problem: receiveKeys }

  /*
    🔒 A backup file's `# Change checksum:` comment (the 0.6.7 layout, `parseVaultBackupFile`)
    is UNTRUSTED text. It becomes a change descriptor only as the receive line's own `/1/*`
    sibling carrying the comment's checksum, and that string then goes through EVERY check
    below that a pasted change line gets. The comment is checked against the sibling's own
    checksum ALWAYS, even when a change descriptor was pasted in its own box (which still wins,
    as it always has, and is checked the same way): a forged comment is 'change_invalid', never
    silently outvoted. The keys and threshold can only be the receive line's. A comment on a
    descriptor with no `/1/*` sibling, or a malformed or doubled one, is refused rather than
    ignored. A file that also states the change branch another way (a second line, or a
    multipath key) must state the same one.
  */
  if (pasted.changeChecksum !== undefined) {
    const sibling = DESCRIPTOR_CHECKSUM_RE.test(pasted.changeChecksum) ? changeDescriptorFor(receive.descriptor) : null
    if (!sibling || `${descriptorBody(sibling)}#${pasted.changeChecksum}` !== sibling) {
      return { ok: false, problem: 'change_invalid' }
    }
    const fileClaim = (pasted.changeDescriptor || multi?.change || '').replace(/\s+/g, '')
    if (fileClaim && fileClaim !== sibling) return { ok: false, problem: 'change_mismatch' }
    if (!changeText.trim()) changeRaw = sibling
  }

  let changeDescriptor: string | undefined
  let changeSource: VaultInput['changeSource'] = 'none'
  if (changeRaw) {
    const change = checkOne(changeRaw)
    if (!change.ok) return { ok: false, problem: 'change_invalid' }
    // For the platform's shape `changeDescriptorBelongsTo` already ties the change keys to the
    // receive ones; any other shape is kept as given, so its keys are checked here too.
    const changeKeys = keySetProblem(change.descriptor, 1)
    if (changeKeys) return { ok: false, problem: changeKeys }
    // Only a descriptor of the platform's shape can be compared key by key. For any other
    // shape the pair is kept as given (the Sign screen's own check still fails closed on it).
    if (parseDescriptorSummary(receive.descriptor) && !changeDescriptorBelongsTo(receive.descriptor, change.descriptor)) {
      return { ok: false, problem: 'change_mismatch' }
    }
    changeDescriptor = change.descriptor
    changeSource = 'given'
  } else {
    const derived = changeDescriptorFor(receive.descriptor)
    if (derived) {
      changeDescriptor = derived
      changeSource = 'derived'
    }
  }

  const summary = parseDescriptorSummary(receive.descriptor)
  return {
    ok: true,
    value: {
      label: pasted.label,
      descriptor: receive.descriptor,
      changeDescriptor,
      changeSource,
      checksumAdded: receive.added,
      summary,
      network: networkName(receive.descriptor),
      firstAddress: receive.address,
      minorityThreshold: !!summary && summary.threshold < minMajorityThreshold(summary.total),
    },
  }
}

/** A key held on this device, public parts only (the Vaults screen's `useOwnKeys`). */
export type DeviceKey = { xpub: string; fingerprint: string; network: NetworkName }

/**
 * Is this descriptor key one of this device's keys?
 * - 'mine': its extended key, canonicalised, IS one of this device's, on the same network;
 * - 'impostor': it carries one of this device's master fingerprints but is a DIFFERENT key;
 * - null: neither.
 *
 * 🚨 **NEVER BY FINGERPRINT ALONE** (security review C2, 2026-11-28). The `[fingerprint/path]`
 * in front of a key is a label the descriptor carries, and the script ignores it: addresses are
 * derived from the xpubs only. A forged descriptor with this device's fingerprint on someone
 * else's xpub showed "This device" beside a key this device cannot sign for, and its addresses
 * matched the (equally forged) platform page character for character. The help makes this screen
 * the deposit check, so the badge is a claim about the KEY: the same rule the builder uses
 * (`readSlots`, full extended key AND network). A fingerprint that is ours on a key that is not
 * is the attack's exact shape, so it is reported, never quietly dropped.
 *
 * The network is the descriptor's own (`sniffDescriptorNetwork`); a key stamped testnet or signet
 * has the same tpub, so those two count as one family here.
 */
export function deviceKeyMatch(
  key: { fingerprint: string; xpub: string },
  descriptorNetwork: 'mainnet' | 'testnet',
  ownKeys: DeviceKey[],
): 'mine' | 'impostor' | null {
  let canonical = key.xpub.trim()
  try {
    canonical = normalizeXpub(canonical, descriptorNetwork)
  } catch {
    /* not a key this network reads: it cannot be ours, and is compared as written */
  }
  const sameFamily = (n: NetworkName) => (n === 'mainnet') === (descriptorNetwork === 'mainnet')
  if (ownKeys.some((k) => sameFamily(k.network) && k.xpub === canonical)) return 'mine'
  const fp = key.fingerprint.trim().toLowerCase()
  if (ownKeys.some((k) => k.fingerprint.toLowerCase() === fp)) return 'impostor'
  return null
}
