/**
 * The `plan` command: the split of one amount, for a token and a destination, printed as lines. It reads the destination's
 * bound views through the chain access, then computes the plan with the same functions as the bridge review. It sends nothing.
 */
import { parseUnits, type Address } from 'viem'
import type { BoundReading } from '../chain/bound-reading'
import type { PairConfig, TokenInfo } from '../model/types'
import { amountWithSymbol, pieceRows, planForAmount, queueAheadLine, shareClause, splitLines, type PlanToken } from './transfer-plan-copy'

/** What the user typed after `plan`: the token symbol, the amount in whole tokens, and the destination chain name. */
export interface PlanRequest {
  readonly symbol: string
  readonly amount: string
  readonly destination: string
}

/** The services the command reads through. */
export interface PlanCommandDependencies {
  readonly pair: PairConfig
  readonly tokens: readonly TokenInfo[]
  readonly readBound: (input: { readonly chainId: number; readonly token: Address }) => Promise<BoundReading | null>
  /** Unix seconds now. */
  readonly now: bigint
}

/**
 * The lines of the plan. A bad request throws with a message that says what to type instead.
 *
 * @param request The token, the amount and the destination the user typed.
 * @param dependencies The pair, the token list, the bound reads and the clock.
 */
export async function runPlanCommand(request: PlanRequest, dependencies: PlanCommandDependencies): Promise<readonly string[]> {
  const { pair, tokens, readBound, now } = dependencies
  const destination = [pair.first, pair.second].find((chain) => chain.name.toLowerCase() === request.destination.toLowerCase())
  if (destination === undefined) throw new Error(`Unknown destination ${request.destination}. Use ${pair.first.name} or ${pair.second.name}.`)
  const source = tokens.find(
    (token) => token.symbol.toLowerCase() === request.symbol.toLowerCase() && token.side !== destination.side && token.counterpart !== null,
  )
  if (source === undefined || source.counterpart === null) throw new Error(`No token ${request.symbol} bridges to ${destination.name} on this pair.`)
  const amount = parseAmount(request.amount, source.decimals)
  const token: PlanToken = { symbol: source.symbol, decimals: source.decimals }
  const reading = await readBound({ chainId: destination.chainId, token: source.counterpart })
  if (reading === null) return [`The bound views of ${source.symbol} on ${destination.name} cannot be read, so no plan can be made.`]
  const plan = planForAmount({ amount, reading, now })
  const header = `Plan for ${amountWithSymbol(amount, token)} to ${destination.name}.`
  const status = statusLine({ destinationName: destination.name, token, reading, now })
  const parked = parkedLines({ destinationName: destination.name, token, reading })
  if (plan === null) return [header, status, ...parked, reading.total > 0n ? 'A queue waits, and this token has no share now, so no split is listed.' : 'No split is needed: the amount arrives now.']
  const windowSeconds = reading.windowSeconds
  return [
    header,
    status,
    ...parked,
    ...splitLines({ plan, token, destinationName: destination.name, windowSeconds }),
    '',
    ...pieceRows({ pieces: plan.split.pieces, token, windowSeconds }),
  ]
}

/**
 * The status line: what the destination can release now, or the queue already waiting, with this token's share.
 *
 * @param input The destination, the token, its bound views and the clock.
 */
function statusLine(input: { readonly destinationName: string; readonly token: PlanToken; readonly reading: BoundReading; readonly now: bigint }): string {
  const { destinationName, token, reading, now } = input
  if (reading.total > 0n) return queueAheadLine({ token, destinationName, reading })
  const window = reading.windowSeconds === 86_400n ? 'today' : 'in this window'
  const releasable = reading.allowanceNow === 0n ? `${destinationName} can release nothing ${window}` : `${destinationName} can release ${amountWithSymbol(reading.allowanceNow, token)} ${window}`
  return reading.shareBps === 0n ? `${releasable} (this token is uncapped now).` : `${releasable} (this token: ${shareClause({ reading, now })}).`
}

/**
 * The line for parked entries: refused payouts that the destination still owes to their receivers. Empty when none is parked.
 *
 * @param input The destination, the token and its bound views.
 */
function parkedLines(input: { readonly destinationName: string; readonly token: PlanToken; readonly reading: BoundReading }): readonly string[] {
  const { destinationName, token, reading } = input
  if (reading.parkedTotal === 0n) return []
  return [`${amountWithSymbol(reading.parkedTotal, token)} is parked on ${destinationName}: the token refused those payouts. They stay owed to the receivers, and anyone can try again.`]
}

/**
 * Parses a whole-token amount into base units. It throws when the text is not a positive number.
 *
 * @param text The amount the user typed, for example `250` or `12.5`.
 * @param decimals The decimals of the token.
 */
export function parseAmount(text: string, decimals: number): bigint {
  let amount: bigint
  try {
    amount = parseUnits(text, decimals)
  } catch {
    throw new Error(`The amount ${text} is not a number.`)
  }
  if (amount <= 0n) throw new Error(`The amount ${text} must be above zero.`)
  return amount
}

