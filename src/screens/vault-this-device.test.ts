import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
  🚨 The Vaults screen's "This device" tag and the file import (security review C2, 2026-11-28).
  Source scrapes, as in sign-review.test.ts: the rule itself (lib/vault-input.ts deviceKeyMatch)
  is pinned by vault-input.test.ts; what can only regress HERE is the screen going back to the
  fingerprint label, or the import saving a file nobody looked at.
*/
const SRC = readFileSync(join(process.cwd(), 'src/screens/VaultsScreen.tsx'), 'utf8')

function fn(name: string): string {
  const at = SRC.indexOf(`function ${name}(`)
  expect(at, `${name} not found, did it get renamed?`).toBeGreaterThan(-1)
  const next = SRC.indexOf('\nfunction ', at + 10)
  return SRC.slice(at, next === -1 ? undefined : next)
}

describe('🚨 "This device" is decided by the key, never by the fingerprint label', () => {
  it('no part of the screen matches on fingerprints any more', () => {
    expect(SRC).not.toMatch(/ownFingerprints/)
  })

  it.each(['VaultPreview', 'VaultRow', 'VaultPage'])('%s asks deviceKeyMatch', (name) => {
    expect(fn(name)).toMatch(/deviceKeyMatch\(/)
  })

  it('the preview and the vault page say so loudly when our fingerprint sits on another key', () => {
    expect(fn('VaultPreview')).toMatch(/impostor[^\n]*vaults\.impostorWarning/)
    expect(fn('VaultPage')).toMatch(/'impostor'\)[^\n]*vaults\.impostorWarning/)
    expect(fn('DeviceKeyTag')).toMatch(/'impostor'[\s\S]*vaults\.summaryNotThisDevice/)
  })

  it('the preview does not call a vault "ready" while a key claims to be ours and is not', () => {
    expect(fn('VaultPreview')).toMatch(/impostor \? <Alert kind="error">[^\n]*: <Alert kind="ok">\{t\('vaults\.preview\.ready'\)\}/)
  })
})

describe('🚨 an imported vault file is previewed before it is saved', () => {
  it('importFile fills the box and never saves', () => {
    const body = SRC.slice(SRC.indexOf('async function importFile'), SRC.indexOf('return (', SRC.indexOf('async function importFile')))
    expect(body).toMatch(/setText\(res\.text\)/)
    expect(body).not.toMatch(/\bsave\(/)
    expect(body).not.toMatch(/addVaultBackup/)
  })
})

describe('fix review, 2026-11-28', () => {
  it('the preview header dot turns red, not green, when a key is an impostor', () => {
    expect(fn('VaultPreview')).toMatch(/impostor \? 'bg-red-500' : 'bg-emerald-500'/)
  })
  it('🚨 adding a change descriptor refuses every problem except an unreadable saved receive line', () => {
    const form = fn('AddChangeDescriptorForm')
    expect(form).toMatch(/if \(!check\.ok && check\.problem !== 'not_a_descriptor' && check\.problem !== 'bad_checksum'\) \{/)
  })
})
