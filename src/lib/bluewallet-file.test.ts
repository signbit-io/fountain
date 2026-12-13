import { describe, it, expect } from 'vitest'
import * as ecc from '@bitcoinerlab/secp256k1'
import { BIP32Factory } from 'bip32'
import { changeDescriptorFor, deriveAddress, withChecksum } from './build-descriptor'
import { readVaultInput } from './vault-input'
import { fileLabel, formatVaultBackupFile, parseVaultBackupFile } from './vaults'

/*
  The vault backup file BlueWallet can import (gate 7e, Fountain 0.6.7): one descriptor line,
  the change branch as a `# Change checksum:` comment. Format and reasons: `lib/vaults.ts`,
  above `parseVaultBackupFile`. The platform (`src/lib/vault-backup-file.ts`) writes the same
  bytes, and its test pins the same GOLDEN_FILE.
*/

const bip32 = BIP32Factory(ecc)

/*
  🔎 A PORT OF BLUEWALLET'S IMPORT for a plain-text file, so "BlueWallet reads it" is a test and
  not a belief. From `MultisigHDWallet` in class/wallets/multisig-hd-wallet.ts at commit
  f6c5721eaa7ffd763c321aca4b25ade66577107f (BlueWallet/BlueWallet), statement for statement:
  - the Coldcard/Cobo text loop, L601-L653;
  - the descriptor branch, L658-L724 (plain text becomes `json.descriptor = secret`, the whole
    file, L658-L660);
  - `addCosigner`'s checks, L243-L286 (fingerprint required for an xpub, path valid, xpub valid,
    "Duplicate fingerprint");
  - `isXpubString`, L433-L435 (no `tpub`: a testnet key takes the mnemonic branch and fails);
  - the SCRIPT TYPE: the text loop's `Format:` case, L619-L633, and the descriptor branch's
    `includes('sh(wsh(')` / `includes('wsh(')` / `includes('sh(')`, L664-L670, which also run on
    the WHOLE file, label included; then `getFormat`, L1443-L1449 (the flags accumulate, native
    wins). A label with `sh(wsh(` in it would silently make the vault P2SH-P2WSH (`3…` addresses).
  Left out: JSON and UR inputs (our file is neither) and the mnemonic/Electrum-seed branches,
  which a descriptor's key can never satisfy, so they are reduced to the error they end in.
  https://github.com/BlueWallet/BlueWallet/blob/f6c5721eaa7ffd763c321aca4b25ade66577107f/class/wallets/multisig-hd-wallet.ts
*/
function blueWalletImport(secret: string): { m: number; n: number; fingerprints: string[]; paths: string[]; format: string } {
  let m = 0
  let native = false
  let wrapped = false
  let legacy = false
  const cosigners: string[] = []
  const fingerprints: string[] = []
  const paths: string[] = []
  const isXpubString = (x: string) => ['xpub', 'ypub', 'zpub', 'Ypub', 'Zpub'].includes(x.substring(0, 4))
  const isXprvString = (x: string) => ['xprv', 'yprv', 'zprv', 'Yprv', 'Zprv'].includes(x.substring(0, 4))
  const isPathValid = (p: string) => {
    try {
      // BlueWallet passes `new Uint8Array(32)`; this repo's bip32 wants a Buffer of the same bytes.
      bip32.fromSeed(Buffer.alloc(32)).derivePath(p)
      return true
    } catch {
      return false
    }
  }
  const isXpubValid = (k: string) => {
    try {
      bip32.fromBase58(k)
      return true
    } catch {
      return false
    }
  }
  const addCosigner = (key: string, fingerprint?: string, path?: string) => {
    if (isXpubString(key) && !fingerprint) throw new Error('fingerprint is required when adding cosigner as xpub (watch-only)')
    if (path && !isPathValid(path)) throw new Error('path is not valid')
    if (isXprvString(key)) {
      /* nop */
    } else if (isXpubString(key)) {
      if (!isXpubValid(key)) throw new Error('Not a valid xpub: ' + key)
    } else {
      throw new Error('Not a valid mnemonic phrase')
    }
    if (fingerprint && fingerprints.indexOf(fingerprint.toUpperCase()) !== -1 && fingerprint !== '00000000') {
      throw new Error('Duplicate fingerprint')
    }
    cosigners.push(key)
    fingerprints.push((fingerprint ?? '').toUpperCase())
    paths.push(path ?? '')
  }

  // coldcard & cobo txt format (L601-L653)
  let customPath: string | undefined
  for (const line of secret.split('\n')) {
    const [key, ...valueParts] = line.split(':')
    const value = valueParts.join(':')
    switch (key) {
      case 'Name':
      case 'Derivation':
        break
      case 'Format':
        switch (value.trim()) {
          case 'P2WSH':
            native = true
            break
          case 'P2SH-P2WSH':
          case 'P2WSH-P2SH':
            wrapped = true
            break
          case 'P2SH':
            legacy = true
            break
        }
        break
      case 'Policy':
        m = parseInt(value.trim().split('of')[0].trim(), 10)
        break
      default:
        if (key && value && isXpubString(value.trim())) addCosigner(value.trim(), key, customPath)
        else if (key.replace('#', '').trim() === 'derivation') customPath = value.trim()
        else if (key === 'seed') throw new Error('Not a valid mnemonic phrase')
    }
  }

  // wallet descriptor (L658-L724)
  const descriptor = secret.indexOf('sortedmulti(') ? secret : undefined
  if (secret.indexOf('sortedmulti(') !== -1 && descriptor) {
    if (descriptor.includes('sh(wsh(')) wrapped = true
    else if (descriptor.includes('wsh(')) native = true
    else if (descriptor.includes('sh(')) legacy = true
    const s2 = descriptor.substr(descriptor.indexOf('sortedmulti(') + 12)
    const s3 = s2.split(',')
    const M = parseInt(s3[0], 10)
    if (M) m = M
    for (let c = 1; c < s3.length; c++) {
      const match = s3[c].match(/\[([^\]]+)\](.*)/)
      if (match && match.length === 3) {
        const hexFingerprint = match[1].split('/')[0]
        let path = 'm/' + match[1].split('/').slice(1).join('/').replace(/[h]/g, "'")
        if (path === 'm/') path = 'm/0'
        let xpub = match[2]
        if (xpub.indexOf('/') !== -1) xpub = xpub.substr(0, xpub.indexOf('/'))
        if (xpub.indexOf(')') !== -1) xpub = xpub.substr(0, xpub.indexOf(')'))
        addCosigner(xpub, hexFingerprint.toUpperCase(), path)
      }
    }
    if (cosigners.length === 0) throw new Error('Could not parse cosigner in a descriptor')
  }
  // getFormat (L1443-L1449)
  const format = native ? 'p2wsh' : wrapped ? 'p2sh-p2wsh' : legacy ? 'p2sh' : 'none'
  return { m, n: cosigners.length, fingerprints, paths, format }
}

/** The mainnet 2-of-3 BlueWallet's own test imports, with the addresses it expects
 *  (tests/unit/multisig-hd-wallet.test.js L1657-L1697 at the same commit). */
const BW_RECEIVE =
  "wsh(sortedmulti(2,[1104442d/48h/0h/0h/2h]xpub6ERaLLFZ3qu7X4cpiMAvSZ6UZVXJfxY5FoNvVJgai1V78DmeNHTcNVfu4cK2RmvTNXU4s1tFpGMPTwqoQ1RraE2o9iiNw2s2aHESpandSFY/0/*,[8cce63f8/48h/0h/0h/2h]xpub6FCSLcRY99737oUAnvXd1k2gSz9P4zi4gQJ8UChSPSCxCK7XS9kLzoLHKNBiR26d3ivT7w3oka9f4BepVLoQ875XzgejjbDo626R6NBUJDW/0/*,[bf27bd7b/48h/0h/0h/2h]xpub6FE9uTPh1RxPRAfFVaET75vdfdQzXKZrT7LxukkqY4KhwUm4haMSPCwERfPouG6da6uZTRCXettvYFDck7nbw6JdBztGr1VBLonWch7NpJo/0/*))#erxvm6x2"
const BW_RECEIVE_0 = 'bc1q338rmdygx0weah4pdrp9xyycxlv2t48276gk3gxmg6m7xdkkglsqgzm6mz'
const BW_CHANGE_0 = 'bc1qcgn73pjlwtt6krs2u6as0kh2jp486fa0t93yyq4d7xxxc37rf24qg67ewq'
const BW_FPS = ['1104442D', '8CCE63F8', 'BF27BD7B']
const BW_CHANGE = changeDescriptorFor(BW_RECEIVE) as string

/** The platform/Fountain golden pair (build-descriptor.test.ts; the platform's own builder). */
const GOLDEN_RECEIVE =
  "wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz/0/*,[8dfc9b34/48'/1'/0'/2']tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq/0/*,[56c4fac3/48'/1'/0'/2']tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD/0/*))#lls4p9kd"
const GOLDEN_CHANGE =
  "wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz/1/*,[8dfc9b34/48'/1'/0'/2']tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq/1/*,[56c4fac3/48'/1'/0'/2']tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD/1/*))#62m0lrx9"

/** 🔗 THE CONTRACT. The platform's vault-backup-file.test.ts asserts this exact string too. */
const GOLDEN_FILE = [
  '# SignBit vault backup',
  '# Label: Family',
  '# Policy: 2-of-3',
  '# Network: testnet',
  '# Keep this safe. It is required to recover funds.',
  '',
  GOLDEN_RECEIVE,
  '',
  '# The change descriptor is the line above with /1/* in place of /0/*.',
  '# Change checksum: 62m0lrx9',
  '',
].join('\n')

/** The layout both sides wrote before 0.6.7 (receive, then the change line). */
const OLD_FILE = [
  '# SignBit vault backup',
  '# Label: Family',
  '# Policy: 2-of-3',
  '# Network: testnet',
  '# Keep this safe. It is required to recover funds.',
  '',
  GOLDEN_RECEIVE,
  '',
  '# Change descriptor (for classifying change vs. recipient outputs)',
  '',
  GOLDEN_CHANGE,
  '',
].join('\n')

/** A different vault: the golden keys at 1-of-3, so the keys match but the threshold does not. */
const OTHER_CHANGE = withChecksum(GOLDEN_CHANGE.split('#')[0].replace('sortedmulti(2,', 'sortedmulti(1,'))

describe('the vault backup file, 0.6.7 layout', () => {
  it('writes the golden bytes the platform writes', () => {
    expect(formatVaultBackupFile({ label: 'Family', descriptor: GOLDEN_RECEIVE, changeDescriptor: GOLDEN_CHANGE })).toBe(GOLDEN_FILE)
    // With no change stored, the sibling is worked out, and the bytes are the same.
    expect(formatVaultBackupFile({ label: 'Family', descriptor: GOLDEN_RECEIVE })).toBe(GOLDEN_FILE)
  })

  it('round-trips: the change branch comes back from the checksum comment', () => {
    const r = readVaultInput(GOLDEN_FILE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.label).toBe('Family')
    expect(r.value.descriptor).toBe(GOLDEN_RECEIVE)
    expect(r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
    expect(r.value.changeSource).toBe('given')
  })

  it('still reads the older two-line file', () => {
    const r = readVaultInput(OLD_FILE)
    expect(r.ok && r.value.descriptor).toBe(GOLDEN_RECEIVE)
    expect(r.ok && r.value.changeDescriptor).toBe(GOLDEN_CHANGE)
    expect(r.ok && r.value.changeSource).toBe('given')
  })

  it('keeps a change branch that is not the /1/* sibling in full, on its own line', () => {
    const odd = withChecksum(GOLDEN_CHANGE.split('#')[0].replace("[4ba43603/48'/1'/0'/2']", "[4ba43603/48h/1h/0h/2h]"))
    const text = formatVaultBackupFile({ label: 'Family', descriptor: GOLDEN_RECEIVE, changeDescriptor: odd })
    expect(text).not.toContain('# Change checksum:')
    expect(parseVaultBackupFile(text).changeDescriptor).toBe(odd)
  })
})

describe('🔒 the checksum comment is untrusted', () => {
  it('refuses a forged checksum (one character changed)', () => {
    const forged = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9', '# Change checksum: 62m0lrx8')
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'change_invalid' })
  })

  it('refuses a forged comment even when a change descriptor is pasted in its own box', () => {
    const forged = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9', '# Change checksum: 62m0lrx8')
    expect(readVaultInput(forged, GOLDEN_CHANGE)).toEqual({ ok: false, problem: 'change_invalid' })
    expect(readVaultInput(GOLDEN_FILE, GOLDEN_CHANGE).ok).toBe(true)
  })

  it("refuses a comment naming ANOTHER descriptor's checksum, even a real one", () => {
    // The checksum of a 1-of-3 over the same keys: valid, but not the receive line's sibling.
    const forged = GOLDEN_FILE.replace('62m0lrx9', OTHER_CHANGE.split('#')[1])
    expect(readVaultInput(forged)).toEqual({ ok: false, problem: 'change_invalid' })
  })

  it('refuses a file whose change line and comment disagree, whichever is the forgery', () => {
    // A 1-of-3 change line beside an honest comment.
    const withLine = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9\n', `# Change checksum: 62m0lrx9\n\n${OTHER_CHANGE}\n`)
    expect(readVaultInput(withLine)).toEqual({ ok: false, problem: 'change_mismatch' })
    // The same 1-of-3 line with the comment rewritten to its checksum.
    const both = withLine.replace('# Change checksum: 62m0lrx9', `# Change checksum: ${OTHER_CHANGE.split('#')[1]}`)
    expect(readVaultInput(both).ok).toBe(false)
    // An honest line beside an honest comment is fine.
    const honest = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9\n', `# Change checksum: 62m0lrx9\n\n${GOLDEN_CHANGE}\n`)
    expect(readVaultInput(honest).ok).toBe(true)
  })

  it('refuses two different checksum comments, and a malformed one', () => {
    const doubled = `${GOLDEN_FILE}# Change checksum: 62m0lrx8\n`
    expect(readVaultInput(doubled)).toEqual({ ok: false, problem: 'change_invalid' })
    const malformed = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9', '# Change checksum: 62m0lrx9!')
    expect(readVaultInput(malformed)).toEqual({ ok: false, problem: 'change_invalid' })
    const empty = GOLDEN_FILE.replace('# Change checksum: 62m0lrx9', '# Change checksum:')
    expect(readVaultInput(empty)).toEqual({ ok: false, problem: 'change_invalid' })
  })
})

describe('🔎 BlueWallet reads the file (a port of its import code)', () => {
  const bwFile = formatVaultBackupFile({ label: 'Family', descriptor: BW_RECEIVE, changeDescriptor: BW_CHANGE })

  it('the port reproduces BlueWallet’s own test for this descriptor', () => {
    const w = blueWalletImport(BW_RECEIVE)
    expect(w).toEqual({ m: 2, n: 3, fingerprints: BW_FPS, paths: ["m/48'/0'/0'/2'", "m/48'/0'/0'/2'", "m/48'/0'/0'/2'"], format: 'p2wsh' })
    // And its script-type detection: the same keys wrapped in sh() read as P2SH-P2WSH.
    expect(blueWalletImport(`sh(${BW_RECEIVE.split('#')[0]})`).format).toBe('p2sh-p2wsh')
  })

  it('a label naming a script wrapper cannot change the script type', () => {
    const hostile = ['sh(wsh( vault', 'Sh(WsH(x', 'wsh(', 'sh(', 'Format: P2SH', 'tr(multi(']
    for (const label of hostile) {
      const written = formatVaultBackupFile({ label, descriptor: BW_RECEIVE, changeDescriptor: BW_CHANGE })
      expect(blueWalletImport(written)).toEqual(blueWalletImport(BW_RECEIVE))
    }
    // Undefended, a `sh(wsh(` label silently makes it P2SH-P2WSH: other addresses, no error.
    expect(blueWalletImport(bwFile.replace('# Label: Family', '# Label: sh(wsh( vault')).format).toBe('p2sh-p2wsh')
    // The platform's `fileLabel` pins the same strings.
    expect(fileLabel('sh(wsh( vault')).toBe('sh (wsh ( vault')
    expect(fileLabel('Sh(WsH(x')).toBe('Sh (WsH (x')
    expect(fileLabel('tr(multi(a)')).toBe('tr (multi (a)')
    expect(fileLabel('Family (2026)')).toBe('Family (2026)')
  })

  it('imports the 0.6.7 file as the same 2-of-3', () => {
    expect(bwFile).toContain('# Change checksum: ')
    expect(blueWalletImport(bwFile)).toEqual(blueWalletImport(BW_RECEIVE))
  })

  it('fails on the old two-line file, and on a change descriptor behind a #, which is why the comment is a checksum', () => {
    const oldLayout = OLD_FILE.replace(GOLDEN_RECEIVE, BW_RECEIVE).replace(GOLDEN_CHANGE, BW_CHANGE)
    expect(() => blueWalletImport(oldLayout)).toThrow('Duplicate fingerprint')
    const commented = bwFile.replace(/# Change checksum: .*\n/, `# Change descriptor: ${BW_CHANGE}\n`)
    expect(() => blueWalletImport(commented)).toThrow('Duplicate fingerprint')
  })

  it('a hostile label cannot add a cosigner or change the threshold', () => {
    const attacker = "sortedmulti(1,[deadbeef/48h/0h/0h/2h]xpub6ERaLLFZ3qu7X4cpiMAvSZ6UZVXJfxY5FoNvVJgai1V78DmeNHTcNVfu4cK2RmvTNXU4s1tFpGMPTwqoQ1RraE2o9iiNw2s2aHESpandSFY,"
    // Undefended, BlueWallet would start reading at the label: a 1-of-4 with an extra key.
    const raw = bwFile.replace('# Label: Family', `# Label: ${attacker}`)
    expect(blueWalletImport(raw).m).toBe(1)
    const written = formatVaultBackupFile({ label: attacker, descriptor: BW_RECEIVE, changeDescriptor: BW_CHANGE })
    expect(blueWalletImport(written)).toEqual(blueWalletImport(BW_RECEIVE))
    // The platform's `fileLabel` pins the same strings.
    expect(fileLabel('Mum SortedMulti(2) and sortedmulti(')).toBe('Mum SortedMulti (2) and sortedmulti (')
    expect(fileLabel('  Family\nvault  ')).toBe('Familyvault')
    expect(fileLabel('xpub stash')).toBe('Vault xpub stash')
    expect(fileLabel('Zpub')).toBe('Vault Zpub')
    expect(fileLabel('my xpub')).toBe('my xpub')
  })

  it('a label that IS an xpub cannot become a cosigner (BlueWallet’s Coldcard text loop)', () => {
    const key = BW_RECEIVE.slice(BW_RECEIVE.indexOf(']') + 1, BW_RECEIVE.indexOf('/0/*'))
    expect(key.length).toBeLessThanOrEqual(120)
    // Undefended: `# Label: xpub…` is read as a cosigner named "# Label", a 2-of-4.
    expect(blueWalletImport(bwFile.replace('# Label: Family', `# Label: ${key}`)).n).toBe(4)
    expect(() => blueWalletImport(bwFile.replace('# Label: Family', '# Label: xpub wallet'))).toThrow('Not a valid xpub')
    for (const label of [key, 'xpub wallet']) {
      const written = formatVaultBackupFile({ label, descriptor: BW_RECEIVE, changeDescriptor: BW_CHANGE })
      expect(blueWalletImport(written)).toEqual(blueWalletImport(BW_RECEIVE))
    }
  })

  it('BlueWallet takes mainnet only: a testnet file is refused whatever its layout', () => {
    expect(() => blueWalletImport(GOLDEN_FILE)).toThrow('Not a valid mnemonic phrase')
  })
})

describe('a BlueWallet-shaped descriptor reads here, with BlueWallet’s own addresses', () => {
  it('as a bare paste (48h paths, mainnet), change worked out', () => {
    const r = readVaultInput(BW_RECEIVE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.network).toBe('mainnet')
    expect(r.value.firstAddress).toBe(BW_RECEIVE_0)
    expect(r.value.changeSource).toBe('derived')
    expect(deriveAddress(r.value.changeDescriptor as string, 0, 'mainnet')).toBe(BW_CHANGE_0)
  })

  it('as a 0.6.7 file, change from the comment', () => {
    const r = readVaultInput(formatVaultBackupFile({ label: 'Family', descriptor: BW_RECEIVE }))
    expect(r.ok && r.value.changeSource).toBe('given')
    expect(r.ok && r.value.changeDescriptor).toBe(BW_CHANGE)
    expect(BW_CHANGE.endsWith('#ukdk9ukz')).toBe(true)
    expect(deriveAddress(BW_CHANGE, 0, 'mainnet')).toBe(BW_CHANGE_0)
  })
})
