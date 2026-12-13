import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, globSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve, sep } from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes as nodeRandomBytes } from 'node:crypto'
import { scrypt } from '@noble/hashes/scrypt'

/*
  🚨 EVERY KEYSTORE AND .sbk BACKUP ALREADY WRITTEN MUST STILL OPEN.

  0.6.7 moved the AES-256-GCM cipher off `node:crypto` (crypto-browserify in the WebView) and
  onto @noble/ciphers, so the polyfill and its elliptic/pbkdf2 code could leave the bundle. A
  cipher swap is the one change that can lock a user out of a backup they made years ago, on
  the day they need it, so this file pins the format from both directions with REAL bytes:

  1. The two envelopes below were sealed by the 0.6.6 code (node:crypto cipher) with a pinned
     salt and IV. ⚠️ Before the swap they were also re-sealed with crypto-browserify itself,
     the cipher the WebView actually shipped, and it produced the identical `ct` and `tag`, so
     these are the bytes real users hold, not only what Node writes.
  2. GCM is deterministic for a given key, IV and plaintext. With the salt and IV pinned, the
     current encrypt must reproduce those envelopes BYTE FOR BYTE.
  3. With random salt and IV, current output must open under the 0.6.6 algorithm (rebuilt
     here from node:crypto + noble scrypt), and 0.6.6 output must open under the current code.

  If a test here fails, do NOT regenerate the constants. The constants are what is on disk.
*/

// Salt/IV injection, scoped to THIS file. Anything not queued falls through to the real RNG,
// so the random-direction tests below still draw from crypto.getRandomValues.
const queued: Uint8Array[] = []
vi.mock('@noble/hashes/utils', async (orig) => {
  const real = await orig<typeof import('@noble/hashes/utils')>()
  return {
    ...real,
    randomBytes: (n: number) => {
      const next = queued.shift()
      if (!next) return real.randomBytes(n)
      if (next.length !== n) throw new Error(`fixture queued ${next.length} bytes, code asked for ${n}`)
      return next
    },
  }
})
// Counts scrypt runs, so a test can prove a malformed file is refused BEFORE the 128 MB KDF.
const kdf = vi.hoisted(() => ({ calls: 0 }))
vi.mock('@noble/hashes/scrypt', async (orig) => {
  const real = await orig<typeof import('@noble/hashes/scrypt')>()
  return {
    ...real,
    scrypt: (...args: Parameters<typeof real.scrypt>) => {
      kdf.calls++
      return real.scrypt(...args)
    },
  }
})
const { encryptKeystore, decryptKeystore, encryptPayload, decryptPayload } = await import('./crypto.js')
const { createBackup, readBackup } = await import('./backup.js')

const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 0xff)

const ENTRIES = [
  {
    id: 'a1b2c3d4e5f60718',
    label: 'Clé 鍵 ünïcode',
    mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    createdAt: '2026-01-02T03:04:05.000Z',
    network: 'mainnet' as const,
  },
  {
    id: '0011223344556677',
    label: 'legacy testnet',
    mnemonic: 'legal winner thank year wave sausage worth useful legal winner thank yellow',
    createdAt: '2025-06-07T08:09:10.000Z',
  },
]
const KS_PASS = 'correct horse battery staple'
// Composed (NFC) and decomposed (NFD) spellings of the same passphrase; the backup was sealed
// with the composed one, which the code normalizes (NFKD) before the KDF.
const BK_PASS_NFC = 'café-résumé-naïve'
const BK_PASS_NFD = 'café-résumé-naïve'

/** Keystore sealed by Fountain 0.6.6: salt = 00..0f, IV = a0..ab. */
const KS_066 = {
  version: 1,
  kdf: 'scrypt',
  cipher: 'aes-256-gcm',
  scrypt: { N: 131072, r: 8, p: 1 },
  salt: 'AAECAwQFBgcICQoLDA0ODw==',
  iv: 'oKGio6Slpqeoqaqr',
  tag: 'TTi+HINsBowDGbQMjfcmyA==',
  ct: 'EhaCAb3z5WiKfySGNGD/tmgGZExsJrG/3CVdI5AFEydz+ga+nSqPwgbym1KFAINu04HjstxXd0K6XjnFYMkdqEQPzHM8u/futpjHK+hVITLVUqyx6zz5+iGM3PbplAbbglAjJbomXVg1YkcNsjki/jGEXrEEdpfhOQ5TcuBVR9srtwGdIAFEcHQxIa274ZPyPQxE/sRA61yXsWxT+ErdhR8BWdG75YQ6UGVwkf/Az/dmUKlhVaMb2DsC7msaKOL246FRLltelj2ZmsCV7U9PaI/Wd/LWKO1Bg7OXdVD/ZwQQ9HsNSj0bG1mjtfyDsfZ6L8kgT7wydQxx3cO6X6mpqR4SeASaDfzoBIowzm+2zh6w4ncvJmWQOaSMWg933QRQUTCZiJsjAeuhug6UUf+xRnIUQJpr4Zhe1hHPyiGvAj8y58HGaxaBAcZa3HeRU0aMGsBGor/STDTQJ+zmBOKrIs3PXiguz+i/kRU5cPHMovuAqMzeUVBc8MgavRVFBEXtDzXEWd8YnNBRehJ10rccR/A=',
}

/** .sbk backup sealed by Fountain 0.6.6: salt = 10..1f, IV = b0..bb, payload { keys, vaults: [], locale: 'fr' }. */
const BK_066 = {
  type: 'signbit-backup',
  version: 1,
  createdWith: '0.6.6',
  createdAt: '2026-11-28T19:59:05.591Z',
  kdf: 'scrypt',
  cipher: 'aes-256-gcm',
  scrypt: { N: 131072, r: 8, p: 1 },
  salt: 'EBESExQVFhcYGRobHB0eHw==',
  iv: 'sLGys7S1tre4ubq7',
  tag: 'rNJZVKIykw7Whe/RaKArPQ==',
  ct: '1CD3JweUr2ZFEAoCc2/27pvQGN1b4iDACoZNtWt34vb1IWidtBhI3sInU4v5dedmOnBkMd72e5C9/fkkuCj92HogzeskPdgXqexeqCSNDhjN2dQ68OljVVUHo5AMT4mwLOufTNTn2UeDJ0bZ1VnJ9iKkX1yoUNqlKrichUW3aoR641GVlbeQPMAh9xAuE/yPHbTGuBUxwrn0LtmEPQX+v8WTcvszcdvUAs2zHlLg6R6/Tbi+6EB8tp8/6T4PHGQ6iXO7TbRfbwPxeyp7e1kWWLHIOJv8eTPkf7eCj2Pzhe9VbzmH3kd15/51sJX4uGzjo/ShPPxWwP86Smksyz1Fa1lzDF+sth2zzzTxo/ZI/cgxbaHRIwPgVBgy9qExDwq8ttC8BKT4/Hh0sEo20zV6NUHfDQuO9aGX7TN6rDImxSkoHZcjQFZT5T8sX35kmTNBNwn06/X/g+1UuYp4VMPN9FV3VFxZaABgpWAxarK9LucOuzU3G3IDr5CTuef5QUGENP3GwIuOgqmgkaNGadEW6j9b0OP1XcKMOuhtSSdxUxCqQFaLZfy3DJCmXYsov7H9lptwzQ==',
}

/* ── the 0.6.6 algorithm, rebuilt from node:crypto exactly as crypto.ts had it ── */

type Sealed = { kdf: string; cipher: string; scrypt: { N: number; r: number; p: number }; salt: string; iv: string; tag: string; ct: string }

function oldKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return Buffer.from(scrypt(Buffer.from(passphrase.normalize('NFKD'), 'utf8'), salt, { N, r, p, dkLen: 32 }))
}

function oldEncrypt(plaintext: string, passphrase: string, N = 131072): Sealed {
  const salt = nodeRandomBytes(16)
  const iv = nodeRandomBytes(12)
  const c = createCipheriv('aes-256-gcm', oldKey(passphrase, salt, N, 8, 1), iv)
  const ct = Buffer.concat([c.update(Buffer.from(plaintext, 'utf8')), c.final()])
  return {
    kdf: 'scrypt',
    cipher: 'aes-256-gcm',
    scrypt: { N, r: 8, p: 1 },
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  }
}

function oldDecrypt(s: Sealed, passphrase: string): string {
  const d = createDecipheriv('aes-256-gcm', oldKey(passphrase, Buffer.from(s.salt, 'base64'), s.scrypt.N, s.scrypt.r, s.scrypt.p), Buffer.from(s.iv, 'base64'))
  d.setAuthTag(Buffer.from(s.tag, 'base64'))
  return Buffer.concat([d.update(Buffer.from(s.ct, 'base64')), d.final()]).toString('utf8')
}

afterEach(() => {
  queued.length = 0
})

describe('🚨 COMPAT: files written by 0.6.6 still open', () => {
  it('opens the 0.6.6 keystore to the exact entries', () => {
    expect(decryptKeystore(KS_066 as never, KS_PASS)).toEqual(ENTRIES)
  })

  it('decrypts the 0.6.6 keystore to the exact plaintext bytes', () => {
    const plain = decryptPayload(KS_066, KS_PASS)
    expect(Buffer.from(plain, 'utf8').equals(Buffer.from(JSON.stringify(ENTRIES), 'utf8'))).toBe(true)
  })

  it('opens the 0.6.6 .sbk backup with either spelling of a non-ASCII passphrase', () => {
    const expected = { keys: ENTRIES, vaults: [], locale: 'fr' }
    expect(readBackup(JSON.stringify(BK_066), BK_PASS_NFC)).toEqual(expected)
    expect(readBackup(JSON.stringify(BK_066), BK_PASS_NFD)).toEqual(expected)
  })

  it('still refuses the 0.6.6 keystore under a wrong passphrase', () => {
    expect(() => decryptKeystore(KS_066 as never, KS_PASS + ' ')).toThrow(/passphrase is wrong/)
  })
})

describe('🚨 COMPAT: the current code writes the 0.6.6 format byte for byte', () => {
  it('reproduces the 0.6.6 keystore exactly from the same salt and IV', () => {
    queued.push(seq(0x00, 16), seq(0xa0, 12))
    expect(encryptKeystore(ENTRIES, KS_PASS)).toEqual(KS_066)
  })

  it('reproduces the 0.6.6 backup ciphertext and tag exactly from the same salt and IV', () => {
    queued.push(seq(0x10, 16), seq(0xb0, 12))
    const made = createBackup({ keys: ENTRIES, vaults: [], locale: 'fr' }, BK_PASS_NFC)
    const { createdAt: _a, createdWith: _w, ...sealed } = made
    const { createdAt: _b, createdWith: _x, ...want } = BK_066
    expect(sealed).toEqual(want)
  })

  it('new output opens under the 0.6.6 algorithm, at every awkward length', () => {
    // Empty, sub-block, exactly one block, one over, and a large multi-block non-ASCII payload.
    for (const plain of ['', 'x', 'a'.repeat(16), 'b'.repeat(17), 'Clé 鍵 '.repeat(5000)]) {
      const sealed = encryptPayload(plain, KS_PASS)
      expect(Buffer.from(sealed.tag, 'base64').length, 'full 16-byte GCM tag').toBe(16)
      expect(Buffer.from(sealed.iv, 'base64').length).toBe(12)
      expect(oldDecrypt(sealed, KS_PASS)).toBe(plain)
    }
  })

  it('0.6.6 output with a random salt and IV opens under the current code', () => {
    const plain = JSON.stringify(ENTRIES)
    expect(decryptPayload(oldEncrypt(plain, BK_PASS_NFD), BK_PASS_NFC)).toBe(plain)
  })

  it('reads the KDF cost FROM THE FILE, so an older, cheaper envelope still opens', () => {
    // An N=2^16 file (inside the accepted floor) must derive at 2^16, not the 2^17 default.
    const plain = 'older cost'
    expect(decryptPayload(oldEncrypt(plain, KS_PASS, 65536), KS_PASS)).toBe(plain)
  })
})

describe('🚨 COMPAT: the same bytes under the WebView Buffer polyfill', () => {
  /*
    Vitest gives crypto.ts Node's Buffer; the WebView gives it the `buffer` npm package (via
    vite-plugin-node-polyfills). noble sees whichever one, so both 0.6.6 directions are re-run
    with the polyfill swapped in as the global.
  */
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens the 0.6.6 keystore and reproduces it byte for byte with the polyfill Buffer', async () => {
    const { Buffer: PolyBuffer } = await import('buffer/index.js')
    expect(PolyBuffer).not.toBe(globalThis.Buffer)
    vi.stubGlobal('Buffer', PolyBuffer)
    expect(decryptKeystore(KS_066 as never, KS_PASS)).toEqual(ENTRIES)
    queued.push(seq(0x00, 16), seq(0xa0, 12))
    expect(encryptKeystore(ENTRIES, KS_PASS)).toEqual(KS_066)
  })
})

describe('🚨 COMPAT: the GCM tag is checked in full', () => {
  const generic = /passphrase is wrong, or the keystore is damaged/

  it('refuses a flipped tag bit', () => {
    const tag = Buffer.from(KS_066.tag, 'base64')
    tag[15] ^= 0x01
    expect(() => decryptKeystore({ ...KS_066, tag: tag.toString('base64') } as never, KS_PASS)).toThrow(generic)
  })

  it('refuses a truncated tag, which node:crypto would have accepted', () => {
    for (const len of [4, 8, 12, 15]) {
      const tag = Buffer.from(KS_066.tag, 'base64').subarray(0, len).toString('base64')
      expect(() => decryptKeystore({ ...KS_066, tag } as never, KS_PASS), `${len}-byte tag`).toThrow(generic)
    }
  })

  it('refuses an IV that is not the 12 bytes this app writes, before running scrypt', () => {
    for (const len of [8, 11, 13, 16]) {
      const iv = Buffer.alloc(len, 0xa0).toString('base64')
      kdf.calls = 0
      expect(() => decryptKeystore({ ...KS_066, iv } as never, KS_PASS), `${len}-byte IV`).toThrow(generic)
      expect(kdf.calls, `${len}-byte IV must not reach the KDF`).toBe(0)
    }
    // Control: the counter does see a derivation when the shape is right.
    kdf.calls = 0
    expect(() => decryptKeystore(KS_066 as never, 'wrong')).toThrow(generic)
    expect(kdf.calls).toBeGreaterThan(0)
  })

  it('refuses a truncated tag before running scrypt', () => {
    kdf.calls = 0
    const tag = Buffer.from(KS_066.tag, 'base64').subarray(0, 12).toString('base64')
    expect(() => decryptKeystore({ ...KS_066, tag } as never, KS_PASS)).toThrow(generic)
    expect(kdf.calls).toBe(0)
  })

  it('refuses a file whose tag was moved onto the end of the ciphertext', () => {
    // noble takes ct‖tag as one buffer, so without a length check on `tag` this shape would
    // reassemble into a valid input. It is not a file this app ever wrote.
    const ct = Buffer.concat([Buffer.from(KS_066.ct, 'base64'), Buffer.from(KS_066.tag, 'base64')]).toString('base64')
    expect(() => decryptKeystore({ ...KS_066, ct, tag: '' } as never, KS_PASS)).toThrow(generic)
  })
})

describe('🚨 NO node:crypto IN APP CODE', () => {
  /*
    `@types/node` is installed for the tests, so tsc will happily type-check an app file that
    imports node:crypto, and vitest will run it under real Node. The only place it breaks is
    the WebView, which no test reaches. So the rule is pinned here: the polyfill that made
    node:crypto work there is gone, and importing it again must fail a test, not a user.
  */
  const here = dirname(fileURLToPath(import.meta.url))
  const repoRoot = resolve(here, '../..')

  it('no non-test source file imports crypto, node:crypto or another node builtin crypto path', () => {
    const offenders = globSync('src/**/*.{ts,tsx}', { cwd: repoRoot })
      .map((f) => f.split(sep).join('/'))
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter((f) => /from\s+['"](node:)?crypto['"]|require\(\s*['"](node:)?crypto['"]\s*\)|import\(\s*['"](node:)?crypto['"]\s*\)/.test(readFileSync(resolve(repoRoot, f), 'utf8')))
    expect(offenders).toEqual([])
  })

  it('vite.config.ts no longer polyfills crypto into the WebView', () => {
    const cfg = readFileSync(resolve(repoRoot, 'vite.config.ts'), 'utf8')
    const include = cfg.match(/include:\s*\[([^\]]*)\]/)
    expect(include, 'nodePolyfills include list').not.toBeNull()
    expect(include![1]).not.toMatch(/crypto/)
  })
})
