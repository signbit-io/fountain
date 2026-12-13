import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readPolicyDiff } from './policy-diff'
import { tidySignbitMessage } from './key'

/*
  🚨 C7 (security review, 2026-11-28): the approval box showed the raw paste in six rows, and
  tidying drops blank lines, so padding pushed the fields that matter below the fold while the
  tidied (and signed) text was the platform's exact message. The Sign screen now prints the
  exact text it signs, in full, and a policy change's `diff:` as rows.
*/
// The platform's exact layout (its canonicalPolicyPayload).
const POLICY = [
  'SIGNBIT-POLICY-CHANGE',
  'vault:v1',
  'change:c1',
  'version:3',
  'diff:[{"direction":"loosen","field":"dailyLimitSats","from":100000,"to":500000},{"direction":"loosen","field":"allowlist","from":null,"to":"tb1qexample"}]',
  'expires:2026-12-01T00:00:00.000Z',
].join('\n')

describe('readPolicyDiff', () => {
  it('reads every change as a row', () => {
    expect(readPolicyDiff(POLICY)).toEqual([
      { field: 'dailyLimitSats', from: '100000', to: '500000', direction: 'loosen' },
      { field: 'allowlist', from: null, to: 'tb1qexample', direction: 'loosen' },
    ])
  })

  it('a padded paste, once tidied (the bytes that are signed), gives the same rows', () => {
    const padded = POLICY.replace('\ndiff:', '\n' + '\n'.repeat(30) + '   diff:')
    expect(padded).not.toBe(POLICY)
    const signed = tidySignbitMessage(padded)
    expect(signed).toBe(POLICY)
    expect(readPolicyDiff(signed)).toEqual(readPolicyDiff(POLICY))
  })

  it('anything that is not a readable diff shows no rows (the full text is still shown)', () => {
    expect(readPolicyDiff('SIGNBIT-OWNER-TRANSFER\nnewOwner:x')).toBeNull()
    expect(readPolicyDiff('SIGNBIT-POLICY-CHANGE\nvault:v1')).toBeNull()
    expect(readPolicyDiff('SIGNBIT-POLICY-CHANGE\ndiff:not json')).toBeNull()
    expect(readPolicyDiff('SIGNBIT-POLICY-CHANGE\ndiff:{"field":"x"}')).toBeNull()
    expect(readPolicyDiff('SIGNBIT-POLICY-CHANGE\ndiff:[{"nofield":1}]')).toBeNull()
    expect(readPolicyDiff('SIGNBIT-POLICY-CHANGE\ndiff:[]')).toEqual([])
  })
})

describe('🚨 the Sign screen shows the exact text it signs, in full, before signing', () => {
  const SRC = readFileSync(join(process.cwd(), 'src/screens/SignScreen.tsx'), 'utf8')
  it('prints toSign whole (a wrapping block, not a fixed-height box) under "What you will sign"', () => {
    expect(SRC).toMatch(/t\('sign\.whatYouWillSign'\)\}<\/Label>\s*<pre className="whitespace-pre-wrap[^"]*">\{toSign\}<\/pre>/)
  })
  it('says the text will be tidied BEFORE signing, whenever it will be', () => {
    expect(SRC).toMatch(/const willTidy = mode === 'approval' && toSign !== input\.trim\(\)/)
    expect(SRC).toMatch(/\{willTidy && <Alert kind="info">\{t\('sign\.messageWillTidy'\)\}/)
  })
  it('the policy rows come from toSign, the signed bytes', () => {
    expect(SRC).toMatch(/readPolicyDiff\(toSign\)/)
  })
  it('all of it sits above the Sign button', () => {
    expect(SRC.indexOf("t('sign.whatYouWillSign')")).toBeLessThan(SRC.indexOf('onClick={run}'))
  })
})

describe('🚨 the preview does not depend on an earlier signature', () => {
  it('a new message pasted after signing another still gets "What you will sign"', () => {
    const SRC = readFileSync(join(process.cwd(), 'src/screens/SignScreen.tsx'), 'utf8')
    const at = SRC.indexOf("t('sign.whatYouWillSign')")
    const guard = SRC.lastIndexOf("{mode === 'approval' && input.trim() && (", at)
    expect(guard).toBeGreaterThan(-1)
    expect(SRC.slice(guard, at)).not.toMatch(/output/)
  })
})
