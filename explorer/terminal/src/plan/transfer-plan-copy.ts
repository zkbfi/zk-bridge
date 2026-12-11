/**
 * The transfer planner for the terminal: the plan of one amount, and the sentences that say it. The numbers come from
 * `planTransfer` and the schedule of `@zkb/data`, the same functions the web planner uses. The sentences follow the web
 * planner's words (explorer/web/src/plan/plan-copy.ts), so a user reads the same thing in both. Nothing here blocks,
 * limits or splits a send: the user picks.
 */
import { formatUnits } from 'viem'
import { nextStepOf, planTransfer, scheduledWindowAllowance, type PlanPiece, type TransferPlan } from '@zkb/data'
import type { BoundReading } from '../chain/bound-reading'

/** How many pieces a split lists before it says how many more there are. */
export const MAXIMUM_LISTED_PIECES = 7

/** The planner's share of one window and the window of a token, as the sentences name them. */
export interface PlanToken {
  readonly symbol: string
  readonly decimals: number
}

/** The inputs of {@link planForAmount}. */
export interface PlanForAmountInput {
  readonly amount: bigint
  readonly reading: BoundReading
  /** Unix seconds now. The schedule counts the windows from it. */
  readonly now: bigint
}

/**
 * The plan for an amount on the destination, or null when the amount fits what can be released now, or the token is uncapped.
 * A null plan means nothing is split: the caller shows the whole amount as sent now.
 *
 * @param input The amount, the bound views and the time now.
 */
export function planForAmount(input: PlanForAmountInput): TransferPlan | null {
  const { amount, reading, now } = input
  return planTransfer({
    amount,
    allowanceNow: reading.allowanceNow,
    queuedAhead: reading.total,
    base: reading.base,
    shareBps: reading.shareBps,
    windowAllowance: scheduledWindowAllowance({
      base: reading.base,
      shrinking: !reading.isCopy,
      firstRelayAt: reading.firstRelayAt,
      floorBps: reading.floorBps,
      windowSeconds: reading.windowSeconds,
      now,
    }),
  })
}

/**
 * A count and the name of a window: "1 day", "3 days". A window of one day is named "day"; any other length is "window".
 *
 * @param count How many windows.
 * @param windowSeconds The window length in seconds.
 */
export function windowCount(count: number, windowSeconds: bigint): string {
  const unit = windowSeconds === 86_400n ? 'day' : 'window'
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/**
 * A token amount with its symbol, grouped by thousands: "1,240 zETH".
 *
 * @param value The amount in base units.
 * @param token The token.
 */
export function amountWithSymbol(value: bigint, token: PlanToken): string {
  const [whole, fraction] = formatUnits(value, token.decimals).split('.')
  const grouped = (whole ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${fraction === undefined ? grouped : `${grouped}.${fraction}`} ${token.symbol}`
}

/**
 * A share in basis points as a percentage: 2500 is "25%".
 *
 * @param shareBps The share in basis points.
 */
export function percentText(shareBps: bigint): string {
  return `${Number(shareBps) / 100}%`
}

/**
 * The share of a capped token and its next step, as a clause: "25% per day, 24% from 14 March", or "10% per day, at the floor".
 *
 * @param input The bound views and the time now.
 */
export function shareClause(input: { readonly reading: BoundReading; readonly now: bigint }): string {
  const { reading, now } = input
  const share = `${percentText(reading.shareBps)} per ${reading.windowSeconds === 86_400n ? 'day' : 'window'}`
  const step = nextStepOf({ firstRelayAt: reading.firstRelayAt, at: now, windowSeconds: reading.windowSeconds, floorBps: reading.floorBps })
  if (step === null) return `${share}, at the floor`
  const date = new Date(Number(step.at) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
  return `${share}, ${percentText(step.shareBps)} from ${date}`
}

/**
 * The sentences for a send that the destination may not release in full now. They say what arrives now, what waits in line, and
 * how long the rest takes. A plain transfer is paid in parts; a transfer with a call waits whole. Nothing here blocks the send.
 *
 * @param input The amount, the token, the destination, its bound views (null when unreadable) and whether the send carries a call.
 */
export function bridgeSendLines(input: {
  readonly amount: bigint
  readonly token: PlanToken
  readonly destinationName: string
  readonly reading: BoundReading | null
  readonly now: bigint
  readonly withCall: boolean
}): readonly string[] {
  const { amount, token, destinationName, reading, now, withCall } = input
  if (reading === null) return [`The queue on ${destinationName} cannot be read, so no figures are shown. The send is not held back.`]
  const plan = planForAmount({ amount, reading, now })
  if (plan === null) return fitsLines({ amount, token, destinationName, reading })
  if (withCall) return callLines({ amount, token, destinationName, reading, plan })
  const estimate = timingLine(plan, reading)
  const paidInParts = 'A plain transfer is paid in parts; a transfer with a call waits whole. Anyone may pay the queue, and a runner does it each window.'
  if (reading.total > 0n) {
    return [queueAheadLine({ token, destinationName, reading }), `The whole ${amountWithSymbol(amount, token)} waits behind it.`, estimate.sentence, paidInParts]
  }
  return [
    plan.arrivesNow === 0n ? `Nothing arrives now on ${destinationName}.` : `Arrives now: up to ${amountWithSymbol(plan.arrivesNow, token)}, if nobody else sends first.`,
    `The rest waits in line. ${estimate.sentence}`,
    `This token's share: ${shareClause({ reading, now })}.`,
    paidInParts,
  ]
}

/**
 * The lines for a send with a call. Its whole amount waits until one window can pay all of it, so no part arrives now.
 *
 * @param input The amount, the token, the destination, the bound views and the plan of the amount.
 */
function callLines(input: { readonly amount: bigint; readonly token: PlanToken; readonly destinationName: string; readonly reading: BoundReading; readonly plan: TransferPlan }): readonly string[] {
  const { amount, token, destinationName, reading, plan } = input
  const queueLine = reading.total > 0n ? [queueAheadLine({ token, destinationName, reading })] : []
  return [
    ...queueLine,
    `This transfer carries a call, so all ${amountWithSymbol(amount, token)} waits in line on ${destinationName} until one window can pay it whole.`,
    timingLine(plan, reading).sentence,
    'Anyone may pay the queue, and a runner does it each window.',
  ]
}

/** The note that a wait can run longer than its figure: the base is lower while recent arrivals do not count yet. */
const LONGER_WAIT_NOTE = 'It can take longer when many tokens arrived in the last 7 days.'

/** The line that says when the rest (or the whole amount behind a queue) arrives, at least that soon. */
function timingLine(plan: TransferPlan, reading: BoundReading): { readonly sentence: string } {
  if (plan.windowsToPaidInFull === null) return { sentence: 'No time can be given: the bound allows nothing in the windows that come, so no estimate is possible.' }
  return { sentence: `Arrives in at least ${windowCount(plan.windowsToPaidInFull, reading.windowSeconds)}. ${LONGER_WAIT_NOTE}` }
}

/** The lines for an amount that needs no split: it fits now, or the token is uncapped and no queue waits. */
function fitsLines(input: { readonly amount: bigint; readonly token: PlanToken; readonly destinationName: string; readonly reading: BoundReading }): readonly string[] {
  const { amount, token, destinationName, reading } = input
  if (reading.total === 0n) return [`Arrives now: ${amountWithSymbol(amount, token)} on ${destinationName}.`]
  return [queueAheadLine({ token, destinationName, reading }), `The whole ${amountWithSymbol(amount, token)} waits behind it. This token has no share in the bound now, so no split is listed.`]
}

/**
 * The line that says what waits on the destination: no queue, or the amount already in line.
 *
 * @param input The token, the destination and its bound views.
 */
export function queueAheadLine(input: { readonly token: PlanToken; readonly destinationName: string; readonly reading: BoundReading }): string {
  const { token, destinationName, reading } = input
  if (reading.length === 0n) return `No release is in line on ${destinationName}.`
  const count = Number(reading.length)
  return `${amountWithSymbol(reading.total, token)} is already in line on ${destinationName} (${count} ${count === 1 ? 'release' : 'releases'}).`
}

/**
 * The lines that say what a split plan is. A plan the windows cannot finish has no pieces, and its line says why.
 *
 * @param input The plan, the token, the destination and the window length.
 */
export function splitLines(input: { readonly plan: TransferPlan; readonly token: PlanToken; readonly destinationName: string; readonly windowSeconds: bigint }): readonly string[] {
  const { plan, destinationName, windowSeconds } = input
  const { split } = plan
  if (split.pace === 'none') return [`${destinationName} lets out nothing in the windows that come, so no plan of pieces can be made. The queue still pays each window when the bound allows something.`]
  if (split.pace === 'too-long') return ['This amount would need more windows than the planner looks ahead at the current share, so no full plan is listed.']
  const queueNote = plan.queuedAhead > 0n ? [`A queue waits on ${destinationName}, so no piece is sent until it is paid. The first piece follows the window that clears it.`] : []
  return [
    `Send it in ${split.pieces.length} ${split.pieces.length === 1 ? 'piece' : 'pieces'}, one each window. Each piece arrives whole, and the rest stays in your wallet until its turn.`,
    `The last piece is due in at least ${windowCount(split.lastDayOffset, windowSeconds)}. Later windows may allow less when many tokens arrived in the last 7 days.`,
    ...queueNote,
  ]
}

/**
 * The piece rows of a split plan: "Today: 100 USDC", "In 1 day: 200 USDC". The first few, then a count of the rest.
 *
 * @param input The pieces, the token and the window length.
 */
export function pieceRows(input: { readonly pieces: readonly PlanPiece[]; readonly token: PlanToken; readonly windowSeconds: bigint }): readonly string[] {
  const { pieces, token, windowSeconds } = input
  const label = (dayOffset: number): string => (dayOffset === 0 ? 'Today' : `In ${windowCount(dayOffset, windowSeconds)}`)
  const listed = pieces.slice(0, MAXIMUM_LISTED_PIECES).map((piece) => `${label(piece.dayOffset)}: ${amountWithSymbol(piece.amount, token)}`)
  const rest = pieces.length - MAXIMUM_LISTED_PIECES
  return rest > 0 ? [...listed, `and ${rest} more`] : listed
}
