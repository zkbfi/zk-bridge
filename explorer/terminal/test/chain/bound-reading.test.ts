import { describe, expect, test } from 'bun:test'
import { zeroAddress, type Address } from 'viem'
import { readBoundReading, type BoundReading } from '../../src/chain/bound-reading'
import type { ReadClient } from '../../src/chain/live-reads'

const MEDIATOR = '0x0000000000000000000000000000000000000001' as Address
const ZUSDC_ADDRESS = '0x00000000000000000000000000000000000000aa' as Address

/** A read client whose answers are by view name. A view named in `reverting` throws, as a missing view does. */
function clientOf(answers: Record<string, unknown>, reverting: readonly string[] = []): ReadClient {
  return {
    getBalance: async () => 0n,
    readContract: async ({ functionName }) => {
      if (reverting.includes(functionName)) throw new Error('execution reverted')
      if (functionName in answers) return answers[functionName]
      throw new Error(`no answer for ${functionName}`)
    },
  }
}

const VIEWS: Record<string, unknown> = {
  queueLength: 1n,
  queuedTotal: 40n,
  allowanceRemaining: 5n,
  currentShareBps: 1_000n,
  boundShareBps: 1_000n,
  firstRelayAt: 1n,
  boundWindowSeconds: 86_400n,
  nativeTokenAddress: zeroAddress,
  mediatorBalance: 500n,
  parkedTotal: 60n,
}

describe('readBoundReading', () => {
  test('reads the parked total with the other bound views', async () => {
    const reading = (await readBoundReading(clientOf(VIEWS), MEDIATOR, ZUSDC_ADDRESS)) as BoundReading
    expect(reading.parkedTotal).toBe(60n)
    expect(reading.total).toBe(40n)
  })

  test('reads as none parked on a mediator without the parked view, and keeps the other views', async () => {
    const reading = (await readBoundReading(clientOf(VIEWS, ['parkedTotal']), MEDIATOR, ZUSDC_ADDRESS)) as BoundReading
    expect(reading.parkedTotal).toBe(0n)
    expect(reading.total).toBe(40n)
  })

  test('gives null when a required view fails, so the planner reads no bound', async () => {
    expect(await readBoundReading(clientOf(VIEWS, ['queueLength']), MEDIATOR, ZUSDC_ADDRESS)).toBeNull()
  })
})
