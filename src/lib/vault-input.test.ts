import { describe, it, expect } from 'vitest'
import {
  VAULT_SIZES,
  vaultSizeFor,
  keyInputProblem,
  minMajorityThreshold,
  isNoRedundancyQuorum,
  buildVaultDescriptor,
  canonicalKeyOrder,
  descriptorChecksumState,
  changeDescriptorFor,
  splitMultipath,
  toMultisigSlip132,
} from './build-descriptor'
import { readVaultInput, containsPrivateKey, deviceKeyMatch } from './vault-input'
import * as ecc from '@bitcoinerlab/secp256k1'
import { BIP32Factory } from 'bip32'
import { bitcoinNetwork } from './bitcoin-network'
import { withChecksum } from './build-descriptor'
import { formatVaultBackupFile, parseVaultBackupFile, vaultBackupFileName, fitRowsToSize, fitDraftToVaultSize } from './vaults'

/*
  The pieces behind the Vaults screen's fixed-size builder and its read-before-save paste form
  (2026-11-11). The keys and the golden pair are the ones build-descriptor.test.ts pins against
  the platform's own builder, so "the change descriptor worked out here equals the platform's"
  is checked against the platform's bytes, not against this module's own output.
*/
const KEY1 = { xpub: 'tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz', fingerprint: '4ba43603' }
const KEY2 = { xpub: 'tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq', fingerprint: '8dfc9b34' }
const KEY3 = { xpub: 'tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD', fingerprint: '56c4fac3' }
const GOLDEN_RECEIVE =
  "wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz/0/*,[8dfc9b34/48'/1'/0'/2']tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq/0/*,[56c4fac3/48'/1'/0'/2']tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD/0/*))#lls4p9kd"
const GOLDEN_CHANGE =
  "wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz/1/*,[8dfc9b34/48'/1'/0'/2']tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq/1/*,[56c4fac3/48'/1'/0'/2']tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD/1/*))#62m0lrx9"
const FAKE_TPRV = 'tprv8ZgxMBicQKsPd9TeAdPADNnSyH9SSUUbTVeFszDE23Ki6TBB5nCefAdHkK8Fm3qMQR6sHwA56zqRmKmxnHk37JkiFzvncDqoKmPWubu7hDF'

describe('VAULT_SIZES, the builder’s fixed list', () => {
  it('is the platform’s list, in order', () => {
    expect(VAULT_SIZES.map((s) => `${s.m}/${s.n}`)).toEqual(['2/3', '3/5', '4/7', '5/9', '7/11', '8/15'])
  })
  it('every size is a strict majority with a spare key, so none can be refused or warned about', () => {
    for (const s of VAULT_SIZES) {
      expect(s.m).toBeGreaterThanOrEqual(minMajorityThreshold(s.n))
      expect(isNoRedundancyQuorum(s.m, s.n)).toBe(false)
    }
  })
})

describe('vaultSizeFor (restoring an older draft)', () => {
  it('keeps an exact match', () => {
    expect(vaultSizeFor(3, 5)).toEqual({ m: 3, n: 5 })
  })
  it('moves a size that is not on the list to the smallest one with room for every row', () => {
    expect(vaultSizeFor(2, 2)).toEqual({ m: 2, n: 3 })
    expect(vaultSizeFor(3, 4)).toEqual({ m: 3, n: 5 })
    expect(vaultSizeFor(2, 3)).toEqual({ m: 2, n: 3 })
    expect(vaultSizeFor(3, 3)).toEqual({ m: 2, n: 3 })
  })
  it('caps at the largest size', () => {
    expect(vaultSizeFor(9, 16)).toEqual({ m: 8, n: 15 })
  })
})

describe('keyInputProblem (one builder row)', () => {
  it('an empty row is not a problem, and a good key is fine', () => {
    expect(keyInputProblem('', '', 'testnet')).toBeNull()
    expect(keyInputProblem(KEY1.xpub, KEY1.fingerprint, 'testnet')).toBeNull()
    expect(keyInputProblem(toMultisigSlip132(KEY1.xpub, 'testnet'), '', 'testnet')).toBeNull()
  })
  it('names a pasted private key first', () => {
    expect(keyInputProblem(FAKE_TPRV, 'zz', 'testnet')).toBe('private_key')
  })
  it('names the wrong script type and the wrong network', () => {
    expect(keyInputProblem('Upub5' + 'a'.repeat(100), '', 'testnet')).toBe('wrapped')
    expect(keyInputProblem('vpub5' + 'a'.repeat(100), '', 'testnet')).toBe('single_sig')
    expect(keyInputProblem('xpub6' + 'a'.repeat(100), '', 'testnet')).toBe('other_network')
    expect(keyInputProblem(KEY1.xpub, '', 'mainnet')).toBe('other_network')
  })
  it('catches a mistyped key and a malformed fingerprint', () => {
    expect(keyInputProblem(KEY1.xpub.slice(0, -1) + 'A', '', 'testnet')).toBe('invalid')
    expect(keyInputProblem('hello', '', 'testnet')).toBe('invalid')
    expect(keyInputProblem(KEY1.xpub, '4ba4360', 'testnet')).toBe('bad_fingerprint')
    expect(keyInputProblem('', 'nothex!!', 'testnet')).toBe('bad_fingerprint')
  })
})

describe('descriptor text helpers', () => {
  it('reads the checksum state', () => {
    expect(descriptorChecksumState(GOLDEN_RECEIVE)).toBe('ok')
    expect(descriptorChecksumState(GOLDEN_RECEIVE.split('#')[0])).toBe('missing')
    expect(descriptorChecksumState(GOLDEN_RECEIVE.replace('sortedmulti(2', 'sortedmulti(3'))).toBe('wrong')
  })
  it('works out the change descriptor byte for byte as the platform builds it', () => {
    expect(changeDescriptorFor(GOLDEN_RECEIVE)).toBe(GOLDEN_CHANGE)
    expect(changeDescriptorFor(GOLDEN_CHANGE)).toBeNull()
  })
  it('splits a multipath descriptor into the same pair', () => {
    const multi = GOLDEN_RECEIVE.split('#')[0].replace(/\/0\/\*/g, '/<0;1>/*')
    expect(splitMultipath(multi)).toEqual({ receive: GOLDEN_RECEIVE, change: GOLDEN_CHANGE })
    expect(splitMultipath(GOLDEN_RECEIVE)).toBeNull()
  })
})

describe('readVaultInput (the paste form)', () => {
  it('reads a receive descriptor and fills in its change descriptor', () => {
    const r = readVaultInput(GOLDEN_RECEIVE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.descriptor).toBe(GOLDEN_RECEIVE)
    expect(r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
    expect(r.value.changeSource).toBe('derived')
    expect(r.value.summary?.threshold).toBe(2)
    expect(r.value.summary?.total).toBe(3)
    expect(r.value.network).toBe('testnet')
    expect(r.value.firstAddress).toMatch(/^tb1q/)
    expect(r.value.checksumAdded).toBe(false)
  })
  it('joins a descriptor wrapped over several lines', () => {
    const wrapped = GOLDEN_RECEIVE.match(/.{1,60}/g)!.join('\n  ')
    const r = readVaultInput(wrapped)
    expect(r.ok && r.value.descriptor).toBe(GOLDEN_RECEIVE)
  })
  it('adds a missing checksum and says so', () => {
    const r = readVaultInput(GOLDEN_RECEIVE.split('#')[0])
    expect(r.ok && r.value.descriptor).toBe(GOLDEN_RECEIVE)
    expect(r.ok && r.value.checksumAdded).toBe(true)
  })
  it('refuses a changed character', () => {
    const typo = GOLDEN_RECEIVE.replace('[8dfc9b34', '[8dfc9b35')
    expect(readVaultInput(typo)).toEqual({ ok: false, problem: 'bad_checksum' })
  })
  it('reads a whole SignBit backup file, label included', () => {
    const file = formatVaultBackupFile({ label: 'Family', descriptor: GOLDEN_RECEIVE, changeDescriptor: GOLDEN_CHANGE })
    const r = readVaultInput(file)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.label).toBe('Family')
    expect(r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
    expect(r.value.changeSource).toBe('given')
  })
  it('reads a multipath export', () => {
    const multi = GOLDEN_RECEIVE.split('#')[0].replace(/\/0\/\*/g, '/<0;1>/*')
    const r = readVaultInput(multi)
    expect(r.ok && r.value.descriptor).toBe(GOLDEN_RECEIVE)
    expect(r.ok && r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
  })
  it('refuses a change descriptor from a different vault', () => {
    const other = buildVaultDescriptor({ m: 3, keys: canonicalKeyOrder([KEY1, KEY2, KEY3]), network: 'testnet' })
    expect(readVaultInput(GOLDEN_RECEIVE, other.change)).toEqual({ ok: false, problem: 'change_mismatch' })
    expect(readVaultInput(GOLDEN_RECEIVE, 'nonsense')).toEqual({ ok: false, problem: 'change_invalid' })
  })
  it('🚨 refuses any private key before reading anything else', () => {
    expect(containsPrivateKey(`wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']${FAKE_TPRV}/0/*))`)).toBe(true)
    expect(containsPrivateKey(GOLDEN_RECEIVE)).toBe(false)
    expect(readVaultInput(`wsh(sortedmulti(2,${FAKE_TPRV}/0/*))`)).toEqual({ ok: false, problem: 'private_key' })
    expect(readVaultInput(GOLDEN_RECEIVE, FAKE_TPRV)).toEqual({ ok: false, problem: 'private_key' })
  })
  it('says what is not a descriptor, and what is empty', () => {
    expect(readVaultInput('hello there')).toEqual({ ok: false, problem: 'not_a_descriptor' })
    expect(readVaultInput('   ')).toEqual({ ok: false, problem: 'empty' })
  })
})

/*
  🚨 ONE KEY IN TWO SLOTS (security review C3, 2026-11-28). CHECKMULTISIG lets one signature fill
  every slot holding its pubkey, so a "2 of 3" over [A, A, B] is spent by A alone. The paste and
  import paths never ran the builder's duplicate check, and the fingerprints in `[…]` are only
  labels, so the forged file below read as an ordinary 2-of-3 with this device's key in it.
*/
describe('🚨 readVaultInput refuses a descriptor that lists one key twice', () => {
  const slot = (fp: string, xpub: string, path = "48'/1'/0'/2'", tail = '/0/*') => `[${fp}/${path}]${xpub}${tail}`
  const sm = (m: number, ...keys: string[]) => withChecksum(`wsh(sortedmulti(${m},${keys.join(',')}))`)

  it('the same xpub under two fake fingerprints, beside a real key', () => {
    const forged = sm(2, slot('11111111', KEY1.xpub), slot('22222222', KEY1.xpub), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('the same key written as its parent xpub with one more step in the path', () => {
    // KEY1/0/* at index 0 and KEY1's /0 child at index 0 are one public key in different text.
    const child = BIP32Factory(ecc).fromBase58(KEY1.xpub, bitcoinNetwork('testnet') as never).derive(0).toBase58()
    const aliased = withChecksum(
      `wsh(sortedmulti(2,${slot(KEY1.fingerprint, KEY1.xpub)},${slot('33333333', child, "48'/1'/0'/2'/0", '/*')},${slot(KEY3.fingerprint, KEY3.xpub)}))`,
    )
    expect(readVaultInput(aliased)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('a repeat inside a pasted change descriptor of another shape is refused too', () => {
    // Keys with no `[fingerprint/path]` are not the platform's shape, so the pair is not compared
    // key by key (changeDescriptorBelongsTo) and the change line has to be checked on its own.
    const receive = sm(2, `${KEY1.xpub}/0/*`, `${KEY2.xpub}/0/*`, `${KEY3.xpub}/0/*`)
    const changeDup = sm(2, `${KEY1.xpub}/1/*`, `${KEY1.xpub}/1/*`, `${KEY3.xpub}/1/*`)
    expect(readVaultInput(receive).ok).toBe(true)
    expect(readVaultInput(receive, changeDup)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('the same key re-encoded as its SLIP-132 Vpub is not read at all (the descriptor library refuses a Vpub)', () => {
    const forged = sm(2, slot(KEY1.fingerprint, KEY1.xpub), slot('22222222', toMultisigSlip132(KEY1.xpub, 'testnet')), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'not_a_descriptor' })
  })

  it('a genuine vault of three different keys still reads', () => {
    expect(readVaultInput(GOLDEN_RECEIVE).ok).toBe(true)
  })

  /* Fix review, 2026-11-28: variants the index-0 comparison alone did not catch. */
  it('one base xpub on two branches (A/0/* beside A/2/*)', () => {
    const forged = sm(2, slot('11111111', KEY1.xpub), slot('22222222', KEY1.xpub, undefined, '/2/*'), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('a fixed key that meets the wildcard one at address 1 (A/0/* beside A/0/1)', () => {
    const forged = sm(2, slot('11111111', KEY1.xpub), slot('22222222', KEY1.xpub, undefined, '/0/1'), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('the same key only at address 1, from a different base (A/0/* beside A/0 child fixed at /1)', () => {
    // Co-Lead note, 2026-11-28: pins the index-1 pubkey comparison ON ITS OWN. The bases differ
    // (KEY1 vs its /0 child), the fingerprints differ, and at address 0 the keys differ (A/0/0 vs
    // A/0/1). Only at address 1 do they meet: A/0/* gives A/0/1, and the child's fixed /1 is A/0/1.
    const child = BIP32Factory(ecc).fromBase58(KEY1.xpub, bitcoinNetwork('testnet') as never).derive(0).toBase58()
    const forged = sm(2, slot('11111111', KEY1.xpub), slot('22222222', child, "48'/1'/0'/2'/0", '/1'), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'duplicate_key' })
  })

  it('two different keys under one master fingerprint (one seed), as the builder refuses', () => {
    const forged = sm(2, slot(KEY1.fingerprint, KEY1.xpub), slot(KEY1.fingerprint, KEY2.xpub), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'duplicate_key' })
    // The "fingerprint not known" placeholder may repeat.
    const unknown = sm(2, slot('00000000', KEY1.xpub), slot('00000000', KEY2.xpub), slot(KEY3.fingerprint, KEY3.xpub))
    expect(readVaultInput(unknown).ok).toBe(true)
  })
})

describe('🚨 readVaultInput reads only the standard branches (/0/* receive, /1/* change)', () => {
  const slot = (fp: string, xpub: string, tail: string) => `[${fp}/48'/1'/0'/2']${xpub}${tail}`
  const three = (t1: string, t2: string, t3: string) =>
    withChecksum(`wsh(sortedmulti(2,${slot(KEY1.fingerprint, KEY1.xpub, t1)},${slot(KEY2.fingerprint, KEY2.xpub, t2)},${slot(KEY3.fingerprint, KEY3.xpub, t3)}))`)

  it('refuses a receive key on another branch, a fixed index, or a change branch', () => {
    expect(readVaultInput(three('/0/*', '/0/*', '/2/*'))).toEqual({ ok: false, problem: 'nonstandard_path' })
    expect(readVaultInput(three('/0/*', '/0/*', '/0/5'))).toEqual({ ok: false, problem: 'nonstandard_path' })
    expect(readVaultInput(three('/1/*', '/1/*', '/1/*'))).toEqual({ ok: false, problem: 'nonstandard_path' })
  })

  it('refuses a change descriptor that is not on /1/*', () => {
    expect(readVaultInput(GOLDEN_RECEIVE, three('/3/*', '/3/*', '/3/*'))).toEqual({ ok: false, problem: 'nonstandard_path' })
  })

  it('still reads the standard pair, a backup file, and a /<0;1>/* multipath export (Sparrow)', () => {
    expect(readVaultInput(GOLDEN_RECEIVE, GOLDEN_CHANGE).ok).toBe(true)
    expect(readVaultInput(formatVaultBackupFile({ label: 'x', descriptor: GOLDEN_RECEIVE, changeDescriptor: GOLDEN_CHANGE })).ok).toBe(true)
    const multi = readVaultInput(GOLDEN_RECEIVE.split('#')[0].replace(/\/0\/\*/g, '/<0;1>/*'))
    expect(multi.ok && multi.value.changeDescriptor).toBe(GOLDEN_CHANGE)
  })
})

/*
  🚨 "THIS DEVICE" IS A CLAIM ABOUT THE KEY, NOT THE LABEL (security review C2, 2026-11-28). The
  fingerprint in `[…]` is text the descriptor carries and the script ignores, so a forged vault
  with this device's fingerprint on an attacker's xpub showed "This device", and its addresses
  matched the forged platform page. KEY3 plays this device's key here.
*/
describe('🚨 deviceKeyMatch, the "This device" tag', () => {
  const own = [{ xpub: KEY3.xpub, fingerprint: KEY3.fingerprint, network: 'testnet' as const }]

  it('marks the key only when the extended key itself is this device’s', () => {
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint, xpub: KEY3.xpub }, 'testnet', own)).toBe('mine')
    // The same key written in its SLIP-132 multisig encoding is still this device's key.
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint, xpub: toMultisigSlip132(KEY3.xpub, 'testnet') }, 'testnet', own)).toBe('mine')
  })

  it('reports our fingerprint on someone else’s key, never marks it', () => {
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint, xpub: KEY1.xpub }, 'testnet', own)).toBe('impostor')
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint.toUpperCase(), xpub: KEY1.xpub }, 'testnet', own)).toBe('impostor')
  })

  it('this device’s key with another fingerprint written in front is still this device’s key', () => {
    expect(deviceKeyMatch({ fingerprint: '99999999', xpub: KEY3.xpub }, 'testnet', own)).toBe('mine')
  })

  it('needs the network to agree too', () => {
    const mainnetStamped = [{ ...own[0], network: 'mainnet' as const }]
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint, xpub: KEY3.xpub }, 'testnet', mainnetStamped)).toBe('impostor')
    const signetStamped = [{ ...own[0], network: 'signet' as const }]
    expect(deviceKeyMatch({ fingerprint: KEY3.fingerprint, xpub: KEY3.xpub }, 'testnet', signetStamped)).toBe('mine')
  })

  it('a key that is neither is left unmarked', () => {
    expect(deviceKeyMatch({ fingerprint: KEY1.fingerprint, xpub: KEY1.xpub }, 'testnet', own)).toBeNull()
    expect(deviceKeyMatch({ fingerprint: KEY1.fingerprint, xpub: KEY1.xpub }, 'testnet', [])).toBeNull()
  })
})

describe('readVaultInput says when a minority of the keys could spend', () => {
  it('flags a 1-of-3, not a 2-of-3', () => {
    const minority = buildVaultDescriptor({ m: 2, keys: canonicalKeyOrder([KEY1, KEY2, KEY3]), network: 'testnet' }).receive.replace(
      'sortedmulti(2,',
      'sortedmulti(1,',
    )
    const r = readVaultInput(withChecksum(minority.split('#')[0]))
    expect(r.ok && r.value.minorityThreshold).toBe(true)
    const g = readVaultInput(GOLDEN_RECEIVE)
    expect(g.ok && g.value.minorityThreshold).toBe(false)
  })
})

describe('the backup file this app writes', () => {
  it('round-trips through the parser the import uses', () => {
    const text = formatVaultBackupFile({ label: 'Family\nvault', descriptor: GOLDEN_RECEIVE, changeDescriptor: GOLDEN_CHANGE })
    expect(text).toContain('# Policy: 2-of-3')
    expect(text).toContain('# Network: testnet')
    // Since 0.6.7 the change branch is a checksum comment (bluewallet-file.test.ts).
    expect(parseVaultBackupFile(text)).toEqual({ label: 'Familyvault', descriptor: GOLDEN_RECEIVE, changeChecksum: '62m0lrx9' })
    const r = readVaultInput(text)
    expect(r.ok && r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
  })
  it('names the file safely', () => {
    expect(vaultBackupFileName('Family 3-of-5!')).toBe('signbit-vault-family-3-of-5.txt')
    expect(vaultBackupFileName('   ')).toBe('signbit-vault-vault.txt')
  })
})

describe('fitting builder rows to a size', () => {
  const row = (xpub: string, label = '') => ({ id: Math.random().toString(36).slice(2), xpub, fingerprint: '', label })
  it('keeps every row in use, in order, and pads with empty rows', () => {
    const rows = fitRowsToSize([row('a'), row(''), row('b')], 5)
    expect(rows.map((r) => r.xpub)).toEqual(['a', '', 'b', '', ''])
  })
  it('drops only EMPTY rows when shrinking', () => {
    const rows = fitRowsToSize([row('a'), row(''), row(''), row('b'), row('')], 3)
    expect(rows.map((r) => r.xpub)).toEqual(['a', '', 'b'])
  })
  it('a draft already on a listed size is left as it is', () => {
    const keys = [row('a'), row(''), row('')]
    expect(fitDraftToVaultSize({ threshold: 2, keys })).toEqual({ m: 2, n: 3, keys, resized: false })
  })
  it('an older 2-of-2 draft becomes a 2 of 3 with both keys kept', () => {
    const fitted = fitDraftToVaultSize({ threshold: 2, keys: [row('a'), row('b')] })
    expect([fitted.m, fitted.n, fitted.resized]).toEqual([2, 3, true])
    expect(fitted.keys.map((r) => r.xpub)).toEqual(['a', 'b', ''])
  })
  it('an older 4-key draft with a stray empty row becomes a 3 of 5, names kept', () => {
    const fitted = fitDraftToVaultSize({ threshold: 2, keys: [row('a'), row('', 'Bob'), row(''), row('c'), row('d')] })
    expect([fitted.m, fitted.n]).toEqual([3, 5])
    expect(fitted.keys.map((r) => r.xpub || r.label)).toEqual(['a', 'Bob', 'c', 'd', ''])
  })
})
