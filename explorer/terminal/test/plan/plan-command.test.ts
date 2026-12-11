import { describe, expect, test } from 'bun:test'
import type { Address } from 'viem'
import type { BoundReading } from '../../src/chain/bound-reading'
import type { PairConfig, TokenInfo } from '../../src/model/types'
import { parseAmount, runPlanCommand, type PlanCommandDependencies } from '../../src/plan/plan-command'

const DAY = 86_400n
const NOW = 1_000_000_000n
const DESTINATION_TOKEN = `0x${'d'.repeat(40)}` as Address
const PAIR = {
  id: 'test',
  label: 'Test',
  first: { side: 'first', chainId: 1, name: 'Source', nativeSymbol: 'S' },
  second: { side: 'second', chainId: 2, name: 'Dest', nativeSymbol: 'D' },
} as unknown as PairConfig
const TOKENS: TokenInfo[] = [
  { address: `0x${'a'.repeat(40)}` as Address, symbol: 'TST', decimals: 0, side: 'first', counterpart: DESTINATION_TOKEN },
  { address: `0x${'b'.repeat(40)}` as Address, symbol: 'LOCAL', decimals: 0, side: 'first', counterpart: null },
]
const READING: BoundReading = {
  length: 0n,
  total: 0n,
  allowanceNow: 100n,
  base: 10_000n,
  isCopy: true,
  shareBps: 2_500n,
  floorBps: 1_000n,
  firstRelayAt: NOW - 40n * DAY,
  windowSeconds: DAY,
  parkedTotal: 0n,
}

function dependencies(overrides: Partial<PlanCommandDependencies> = {}): PlanCommandDependencies {
  return { pair: PAIR, tokens: TOKENS, now: NOW, readBound: async () => READING, ...overrides }
}

describe('runPlanCommand', () => {
  test('a split prints its pieces, the first for today', async () => {
    const lines = await runPlanCommand({ symbol: 'tst', amount: '300', destination: 'dest' }, dependencies())
    expect(lines).toContain('Today: 100 TST')
    expect(lines).toContain('In 1 day: 200 TST')
  })

  test('the destination reads the bound of the token on that chain', async () => {
    const reads: { chainId: number; token: Address }[] = []
    await runPlanCommand({ symbol: 'TST', amount: '300', destination: 'Dest' }, dependencies({ readBound: async (input) => (reads.push(input), READING) }))
    expect(reads).toEqual([{ chainId: 2, token: DESTINATION_TOKEN }])
  })

  test('an unknown destination is refused and names the two chains', async () => {
    await expect(runPlanCommand({ symbol: 'TST', amount: '1', destination: 'Nowhere' }, dependencies())).rejects.toThrow('Use Source or Dest.')
  })

  test('a token that does not bridge to the destination is refused', async () => {
    await expect(runPlanCommand({ symbol: 'LOCAL', amount: '1', destination: 'Dest' }, dependencies())).rejects.toThrow('No token LOCAL bridges to Dest')
  })

  test('an unreadable bound says so and makes no plan', async () => {
    const lines = await runPlanCommand({ symbol: 'TST', amount: '300', destination: 'Dest' }, dependencies({ readBound: async () => null }))
    expect(lines).toEqual(['The bound views of TST on Dest cannot be read, so no plan can be made.'])
  })
})

describe('parked entries on the plan', () => {
  test('a token with parked entries says what is parked and that the receivers stay owed', async () => {
    const lines = await runPlanCommand({ symbol: 'TST', amount: '300', destination: 'Dest' }, dependencies({ readBound: async () => ({ ...READING, parkedTotal: 250n }) }))
    expect(lines.some((line) => line.includes('is parked on Dest') && line.includes('They stay owed to the receivers'))).toBe(true)
  })

  test('a token with nothing parked says nothing about parked entries', async () => {
    const lines = await runPlanCommand({ symbol: 'TST', amount: '300', destination: 'Dest' }, dependencies())
    expect(lines.some((line) => line.includes('parked'))).toBe(false)
  })
})

describe('parseAmount', () => {
  test('reads a whole-token amount in base units', () => {
    expect(parseAmount('12.5', 2)).toBe(1_250n)
  })

  test('refuses text that is not a number, and zero', () => {
    expect(() => parseAmount('abc', 2)).toThrow('The amount abc is not a number.')
    expect(() => parseAmount('0', 2)).toThrow('must be above zero')
  })
})
