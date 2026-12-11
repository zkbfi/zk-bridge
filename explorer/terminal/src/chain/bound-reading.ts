/**
 * The forgery bound views of one token on a destination mediator, read for the transfer planner: what the current window
 * still lets out, what the queue owes, and the token's share. The views are described in
 * docs/decisions/2026-11-25-forgery-bound-design.md. They are read the way the web page reads them
 * (explorer/web/src/queue/queue-port.ts). A mediator deployed without the bound has none of these views, so every read gives null.
 */
import { erc20Abi, zeroAddress, type Abi, type Address } from 'viem'
import { tokenMediatorAbi } from '@zk-bridge/shared'
import type { ReadClient } from './live-reads'

/** The bound views of one token. Amounts are base units of the token on the destination chain. */
export interface BoundReading {
  /** `queueLength`: the releases that wait. */
  readonly length: bigint
  /** `queuedTotal`: what the queue owes. */
  readonly total: bigint
  /** `allowanceRemaining`: what the current window still lets out before a release queues. */
  readonly allowanceNow: bigint
  /** `mediatorBalance` of a native token, `totalSupply` of a bridged copy: the base the share is taken from. */
  readonly base: bigint
  /** True for a bridged copy: its base is not lowered by a release. */
  readonly isCopy: boolean
  /** `currentShareBps(token)`. Zero means the token is uncapped (a young token). */
  readonly shareBps: bigint
  /** `boundShareBps()`: the floor under every capped phase of the schedule. */
  readonly floorBps: bigint
  /** `firstRelayAt(token)` in Unix seconds. Zero when the token was never relayed. */
  readonly firstRelayAt: bigint
  /** `boundWindowSeconds()`. */
  readonly windowSeconds: bigint
  /** `parkedTotal(token)`: what the parked entries owe. They are refused payouts, still owed to their receivers. Zero on a mediator without the view. */
  readonly parkedTotal: bigint
}

/** Reads the bound views of one token. A read that fails, or a mediator without the bound, gives null. It never throws. */
export async function readBoundReading(client: ReadClient, mediator: Address, token: Address): Promise<BoundReading | null> {
  const mediatorCall = (functionName: string, args: readonly unknown[] = []): Promise<unknown> =>
    client.readContract({ abi: tokenMediatorAbi as Abi, address: mediator, functionName, args })
  // A mediator deployed before parked entries has no `parkedTotal` view: it reverts, and that reads as none parked.
  const parkedTotal = mediatorCall('parkedTotal', [token]).then(
    (total) => total as bigint,
    () => 0n,
  )
  try {
    const [length, total, allowanceNow, shareBps, floorBps, firstRelayAt, windowSeconds, native, parked] = (await Promise.all([
      mediatorCall('queueLength', [token]),
      mediatorCall('queuedTotal', [token]),
      mediatorCall('allowanceRemaining', [token]),
      mediatorCall('currentShareBps', [token]),
      mediatorCall('boundShareBps'),
      mediatorCall('firstRelayAt', [token]),
      mediatorCall('boundWindowSeconds'),
      mediatorCall('nativeTokenAddress', [token]),
      parkedTotal,
    ])) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, Address, bigint]
    const isCopy = native !== zeroAddress
    const base = (await (isCopy
      ? client.readContract({ abi: erc20Abi as Abi, address: token, functionName: 'totalSupply' })
      : mediatorCall('mediatorBalance', [token]))) as bigint
    return { length, total, allowanceNow, base, isCopy, shareBps, floorBps, firstRelayAt, windowSeconds, parkedTotal: parked }
  } catch {
    return null
  }
}
