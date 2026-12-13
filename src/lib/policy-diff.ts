import { messageFields } from './key.js'

/*
  The `diff:` line of a SIGNBIT-POLICY-CHANGE approval, as rows a person can read.

  The platform writes it as compact JSON (the platform's policy code,
  canonicalPolicyPayload): `diff:[{"direction":"loosen","field":"dailyLimitSats","from":100000,
  "to":500000}, …]`. On one long line inside the message, the part that says WHAT the approval
  changes was the part least likely to be read (security review C7, 2026-11-28), so the Sign
  screen also lists it, one row per change.

  ⚠️ DISPLAY ONLY, and read from the SAME text that is signed (SignScreen `toSign`), never from
  the raw paste: the rows must describe the bytes the signature covers. The full message is
  still shown in full beside them; a diff that does not parse simply shows no rows.
*/

export type PolicyDiffRow = {
  field: string
  /** The value before and after, as text; null where the platform wrote null (none / removed). */
  from: string | null
  to: string | null
  direction: 'loosen' | 'tighten' | 'other'
}

const show = (v: unknown): string | null => (v === null || v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v))

/** The rows of a policy change's `diff:`, or null when the message has none that parses. */
export function readPolicyDiff(message: string): PolicyDiffRow[] | null {
  if (!message.trim().startsWith('SIGNBIT-POLICY-CHANGE')) return null
  const raw = messageFields(message).diff
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const rows: PolicyDiffRow[] = []
  for (const e of parsed) {
    if (!e || typeof e !== 'object' || typeof (e as { field?: unknown }).field !== 'string') return null
    const entry = e as { field: string; from?: unknown; to?: unknown; direction?: unknown }
    rows.push({
      field: entry.field,
      from: show(entry.from),
      to: show(entry.to),
      direction: entry.direction === 'loosen' || entry.direction === 'tighten' ? entry.direction : 'other',
    })
  }
  return rows
}
