import { describe, it, expect, vi, afterEach } from 'vitest'

/*
  🚨 keySetProblem FAILS CLOSED (Co-Lead note on the 2026-11-28 security fix). `checkOne` only
  proves address 0 derives; the key checks then expand addresses 0 and 1. A descriptor that
  breaks at address 1 used to return null there, which reads as "nothing wrong" and let it be
  saved with keys the checks never read. It must be refused as 'nonstandard_path'.

  No real descriptor that derives at 0 and throws at 1 is practical to build (it needs a BIP-32
  child that is invalid at exactly that index), so the library is wrapped to throw at index 1.
  In its own file, because the mock applies to the whole file.
*/
const fail = vi.hoisted(() => ({ atIndex: -1 }))

vi.mock('@bitcoinerlab/descriptors', async (importOriginal) => {
  const real = await importOriginal<typeof import('@bitcoinerlab/descriptors')>()
  class Output extends real.Output {
    constructor(opts: ConstructorParameters<typeof real.Output>[0]) {
      if (opts.index === fail.atIndex) throw new Error('cannot expand at this index')
      super(opts)
    }
  }
  return { ...real, Output }
})

const { readVaultInput } = await import('./vault-input')

const GOLDEN_RECEIVE =
  "wsh(sortedmulti(2,[4ba43603/48'/1'/0'/2']tpubDDwf2gdFxFahr9RUtDQCuZmsx34CfdZ7RALAirwC2FGeLBzW1TDiEpqFeRdxLdZD7rfsbZHYwSaT6CLM3TAcYRw6xfRv4U6KCQt4Zuhvjkz/0/*,[8dfc9b34/48'/1'/0'/2']tpubDEXiq2SVhhqALktxfVFgj3C9M3T2G7xL11iezYg2LJAf245YkNyqp2K9TrvHABDCp2232k34UegU4aKEtUZNigit8EEqoLNe2JKMzMiLwYq/0/*,[56c4fac3/48'/1'/0'/2']tpubDEg3kqr2jo5ergkJbFqRHvCpiob7wR7Hi44J7y987G1JZfbzBND77XKTyPZzGvh3uyDf8kexMJnFD9W8FuraJ4wLMsx6YuZVXRSRRcx6QdD/0/*))"

afterEach(() => {
  fail.atIndex = -1
})

describe('🚨 keySetProblem fails closed', () => {
  it('reads a genuine vault while the library works (the wrapper changes nothing by itself)', () => {
    expect(readVaultInput(GOLDEN_RECEIVE).ok).toBe(true)
  })

  it('refuses a descriptor that cannot be expanded at address 1, instead of passing it', () => {
    fail.atIndex = 1
    expect(readVaultInput(GOLDEN_RECEIVE)).toEqual({ ok: false, problem: 'nonstandard_path' })
  })
})
