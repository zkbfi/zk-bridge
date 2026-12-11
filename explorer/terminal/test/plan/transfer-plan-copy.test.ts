import { describe, expect, test } from 'bun:test'
import { UNCAPPED_WINDOW_ALLOWANCE } from '@zkb/data'
import type { BoundReading } from '../../src/chain/bound-reading'
import { bridgeSendLines, pieceRows, planForAmount, splitLines } from '../../src/plan/transfer-plan-copy'

const DAY = 86_400n
const NOW = 1_000_000_000n
const TOKEN = { symbol: 'TST', decimals: 0 }

/** A bound reading of a capped copy: a base of 10,000 and a 25% share, relayed 40 days ago. */
function reading(overrides: Partial<BoundReading> = {}): BoundReading {
  return {
    length: 0n,
    total: 0n,
    allowanceNow: 100n,
    base: 10_000n,
    isCopy: true,
    shareBps: 2_500n,
    floorBps: 1_000n,
    firstRelayAt: NOW - 40n * DAY,
    windowSeconds: DAY,
    ...overrides,
  }
}

describe('planForAmount', () => {
  test('a release larger than the window allowance splits into the window now and the window after', () => {
    const plan = planForAmount({ amount: 300n, reading: reading(), now: NOW, withCall: false })
    expect(plan?.arrivesNow).toBe(100n)
    expect(plan?.queuedRest).toBe(200n)
    expect(plan?.split.pace).toBe('steady')
    expect(plan?.split.pieces).toEqual([
      { dayOffset: 0, amount: 100n },
      { dayOffset: 1, amount: 200n },
    ])
  })

  test('an amount that fits the allowance has no plan', () => {
    expect(planForAmount({ amount: 50n, reading: reading(), now: NOW, withCall: false })).toBeNull()
  })

  test('a token that is uncapped (young) has no plan', () => {
    const young = reading({ shareBps: 0n, allowanceNow: UNCAPPED_WINDOW_ALLOWANCE, firstRelayAt: NOW - 5n * DAY })
    expect(planForAmount({ amount: 100n, reading: young, now: NOW, withCall: false })).toBeNull()
  })
})

describe('bridgeSendLines', () => {
  test('no queue and the amount fits: it arrives now in full', () => {
    expect(bridgeSendLines({ amount: 50n, token: TOKEN, destinationName: 'Dest', reading: reading(), now: NOW, withCall: false })).toEqual(['Arrives now: 50 TST on Dest.'])
  })

  test('larger than the allowance: up to the allowance arrives now, and the rest waits in line', () => {
    const lines = bridgeSendLines({ amount: 300n, token: TOKEN, destinationName: 'Dest', reading: reading(), now: NOW, withCall: false })
    expect(lines[0]).toBe('Arrives now: up to 100 TST, if nobody else sends first.')
    expect(lines[1]).toBe('The rest waits in line. Arrives in at least 1 day. It can take longer when many tokens arrived in the last 7 days.')
  })

  test('a queue ahead: nothing arrives now, and the whole amount waits behind the queue', () => {
    const lines = bridgeSendLines({
      amount: 30n,
      token: TOKEN,
      destinationName: 'Dest',
      reading: reading({ total: 50n, length: 2n }),
      now: NOW,
      withCall: false,
    })
    expect(lines[0]).toBe('50 TST is already in line on Dest (2 releases).')
    expect(lines[1]).toBe('The whole 30 TST waits behind it.')
  })

  test('an uncapped young token: the whole amount arrives now, with no plan', () => {
    const young = reading({ shareBps: 0n, allowanceNow: UNCAPPED_WINDOW_ALLOWANCE, firstRelayAt: NOW - 5n * DAY })
    expect(bridgeSendLines({ amount: 100n, token: TOKEN, destinationName: 'Dest', reading: young, now: NOW, withCall: false })).toEqual(['Arrives now: 100 TST on Dest.'])
  })

  test('a plan too long to finish: the send lines say no time can be given', () => {
    const endless = reading({ allowanceNow: 0n, base: 1_000n, isCopy: true, shareBps: 1_000n, firstRelayAt: NOW - 600n * DAY })
    const lines = bridgeSendLines({ amount: 10n ** 12n, token: TOKEN, destinationName: 'Dest', reading: endless, now: NOW, withCall: false })
    expect(lines[0]).toBe('Nothing arrives now on Dest.')
    expect(lines[1]).toBe('The rest waits in line. No time can be given: the bound allows nothing in the windows that come, so no estimate is possible.')
  })

  test('an unreadable bound: the send is not held back, and the line says so', () => {
    expect(bridgeSendLines({ amount: 5n, token: TOKEN, destinationName: 'Dest', reading: null, now: NOW, withCall: false })).toEqual([
      'The queue on Dest cannot be read, so no figures are shown. The send is not held back.',
    ])
  })

  test('a send with a call larger than the allowance waits whole: no part arrives now', () => {
    const lines = bridgeSendLines({ amount: 300n, token: TOKEN, destinationName: 'Dest', reading: reading(), now: NOW, withCall: true })
    expect(lines[0]).toBe('This transfer carries a call, so all 300 TST waits in line on Dest until one window can pay it whole.')
    expect(lines.some((line) => line.startsWith('Arrives now'))).toBe(false)
  })

  test('a send with a call behind a queue names the queue and says the whole amount waits', () => {
    const lines = bridgeSendLines({ amount: 300n, token: TOKEN, destinationName: 'Dest', reading: reading({ total: 50n, length: 1n }), now: NOW, withCall: true })
    expect(lines[0]).toBe('50 TST is already in line on Dest (1 release).')
    expect(lines[1]).toBe('This transfer carries a call, so all 300 TST waits in line on Dest until one window can pay it whole.')
  })

  test('a send with a call that fits the allowance arrives now, as a plain send does', () => {
    expect(bridgeSendLines({ amount: 50n, token: TOKEN, destinationName: 'Dest', reading: reading(), now: NOW, withCall: true })).toEqual(['Arrives now: 50 TST on Dest.'])
  })

  test('a plain send lists the same figures without a call', () => {
    const lines = bridgeSendLines({ amount: 300n, token: TOKEN, destinationName: 'Dest', reading: reading(), now: NOW, withCall: false })
    expect(lines[0]).toBe('Arrives now: up to 100 TST, if nobody else sends first.')
  })
})

describe('split wording', () => {
  test('a plan the windows never finish gives no pieces and says so', () => {
    const plan = planForAmount({ amount: 10n ** 12n, reading: reading({ allowanceNow: 0n, base: 1_000n, shareBps: 1_000n, firstRelayAt: NOW - 600n * DAY }), now: NOW })
    expect(plan?.split.pace).toBe('too-long')
    expect(splitLines({ plan: plan!, token: TOKEN, destinationName: 'Dest', windowSeconds: DAY })).toEqual([
      'This amount would need more windows than the planner looks ahead at the current share, so no full plan is listed.',
    ])
  })

  test('a base that lets out nothing gives the none pace', () => {
    const plan = planForAmount({ amount: 100n, reading: reading({ allowanceNow: 0n, base: 0n }), now: NOW })
    expect(plan?.split.pace).toBe('none')
  })

  test('piece rows name today and later windows', () => {
    const plan = planForAmount({ amount: 300n, reading: reading(), now: NOW, withCall: false })
    expect(pieceRows({ pieces: plan!.split.pieces, token: TOKEN, windowSeconds: DAY })).toEqual(['Today: 100 TST', 'In 1 day: 200 TST'])
  })
})
