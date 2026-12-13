import { describe, it, expect, vi, beforeEach } from 'vitest'

/*
  🚨 Desktop capture protection never drops between two guarded screens (Co-Lead review of the
  dice diff, 2026-11-28). Closing the dice window and showing the new key's words happen in one
  React commit, which runs the old screen's cleanup before the new screen's effect: the count
  goes 1 → 0 → 1. Turning protection off at that 0 would leave the window capturable for a
  moment just as the 24 words paint. The off is deferred a microtask so it sees the final count.
*/
const invoke = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('./platform', () => ({ IS_MOBILE: false, IS_IOS: false }))

const { acquireSeedProtection, releaseSeedProtection } = await import('./screen-protect')

const settle = () => new Promise((r) => setTimeout(r, 0))
const calls = () => invoke.mock.calls.map((c) => (c as unknown as [string, { on: boolean }])[1].on)

beforeEach(() => {
  invoke.mockClear()
})

describe('🚨 seed screen protection', () => {
  it('goes on with the first guarded screen and off after the last one leaves', async () => {
    acquireSeedProtection()
    expect(calls()).toEqual([true])
    releaseSeedProtection()
    await settle()
    expect(calls()).toEqual([true, false])
  })

  it('stays on through a handoff in one commit (old screen out, new screen in)', async () => {
    acquireSeedProtection() // the dice window
    invoke.mockClear()
    releaseSeedProtection() // its cleanup runs first in the commit...
    acquireSeedProtection() // ...then the word grid's effect
    await settle()
    expect(calls()).not.toContain(false)
    releaseSeedProtection() // the words close
    await settle()
    expect(calls()[calls().length - 1]).toBe(false)
  })
})
