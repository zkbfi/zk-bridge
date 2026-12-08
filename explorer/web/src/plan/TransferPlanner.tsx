/**
 * The transfer planner on the Bridge screen. When the amount is larger than the destination can release now, it shows two
 * equal choices: send at once (the rest queues and is paid as the windows pass) or split over days (pieces, one each window,
 * kept in this browser). It shows nothing when the amount fits, or when the token has no bound. It never blocks the send,
 * never limits the amount field, and never picks a choice for the user.
 */
import { planTransfer, scheduledWindowAllowance, UNCAPPED_SHARE_BPS, type TransferPlan } from "@zkb/data";
import { formatUnits } from "viem";
import { useReducer, useState } from "react";
import type { TokenInfo } from "@terminal/model/types";
import { useServices } from "../app/services";
import { counterpartOf } from "../bridge/bridge-model";
import type { QueueReading } from "../queue/queue-port";
import { useQueueReading } from "../queue/use-queue";
import { canStartSplit, CHOICE_LABELS, DROP_NOTE, dueLine, PLAN_KEPT_NOTE, PLAN_NOT_KEPT_NOTE, pieceRows, planStatusLine, resumeHeading, sendAtOnceLines, splitLines, type PlanCopyInput } from "./plan-copy";
import { dropStoredPlan, findLivePlan, markNextPieceSent, nextPieceOf, planKeyOf, saveStoredPlan, storedPlanOf, type PlanStorage, type StoredPlan } from "./plan-store";

/** Which of the two choices the user opened. Null until the user picks one. */
type Choice = "at-once" | "split" | null;

/** The props of the planner. */
export type TransferPlannerProps = {
  /** The token the user sends, on the source chain. */
  readonly token: TokenInfo | null;
  /** The amount the user typed, in base units, or null when none. */
  readonly amount: bigint | null;
  /** The token list, to find the token on the destination. */
  readonly tokens: readonly TokenInfo[];
  /** The destination chain and its name. */
  readonly destination: { readonly chainId: number; readonly name: string };
  /** Where the plans are kept, or null when the browser keeps nothing. */
  readonly storage: PlanStorage | null;
  /** Writes an amount into the amount field, as the user's text. */
  readonly onFillAmount: (text: string) => void;
};

/**
 * The amount of a stored piece, as the text the amount field takes.
 *
 * @param plan The stored plan, for its decimals.
 * @param amount The piece's amount as a decimal string of base units.
 */
const pieceText = (plan: StoredPlan, amount: string): string => formatUnits(BigInt(amount), plan.decimals);

/** The look of both planner blocks: left-aligned, with a gap between the status, the choices and the details. */
const PLANNER_BLOCK_STYLE = { textAlign: "left", display: "grid", gap: "0.5rem" } as const;

/** The kept plan of a token: its next piece, the way to send it, and how to drop it. */
const KeptPlan = ({ plan, storage, clock, onFillAmount, onChange }: { readonly plan: StoredPlan; readonly storage: PlanStorage | null; readonly clock: number; readonly onFillAmount: (text: string) => void; readonly onChange: () => void }) => {
  const next = nextPieceOf(plan, clock);
  const token = { symbol: plan.symbol, decimals: plan.decimals };
  const rows = pieceRows(plan.pieces.map((piece) => ({ dayOffset: piece.dayOffset, amount: BigInt(piece.amount) })), token, plan.windowSeconds);
  return (
    <section className="zb-verdict" style={PLANNER_BLOCK_STYLE} data-testid="plan-resume">
      <p>{resumeHeading(plan)}</p>
      <p>{dueLine(next, plan.windowSeconds)}</p>
      <ul>
        {rows.map((row) => (
          <li key={row}>{row}</li>
        ))}
      </ul>
      {next === null ? null : (
        <button type="button" className="zb-pill" data-testid="plan-use-piece" onClick={() => onFillAmount(pieceText(plan, next.piece.amount))}>
          Use this piece
        </button>
      )}
      {next === null ? null : (
        <button
          type="button"
          className="zb-pill"
          data-testid="plan-mark-sent"
          onClick={() => {
            markNextPieceSent(storage, plan.key, clock);
            onChange();
          }}
        >
          Mark piece as sent
        </button>
      )}
      <button
        type="button"
        className="zb-pill zb-pill-outline"
        data-testid="plan-drop"
        onClick={() => {
          dropStoredPlan(storage, plan.key, clock);
          onChange();
        }}
      >
        Drop plan
      </button>
      <p>{DROP_NOTE}</p>
    </section>
  );
};

/** The split choice: its pieces, and the button that keeps the plan. */
const SplitChoice = ({ plan, copy, notKept, onStart }: { readonly plan: TransferPlan; readonly copy: PlanCopyInput; readonly notKept: boolean; readonly onStart: () => void }) => (
  <div data-testid="choice-split-detail">
    {splitLines(copy).map((line) => (
      <p key={line}>{line}</p>
    ))}
    {plan.split.pace === "steady" ? (
      <ul>
        {pieceRows(plan.split.pieces, copy.token, copy.windowSeconds).map((row) => (
          <li key={row}>{row}</li>
        ))}
      </ul>
    ) : null}
    {canStartSplit(plan.split) ? (
      <>
        <p>{PLAN_KEPT_NOTE}</p>
        <button type="button" className="zb-pill" data-testid="plan-start" onClick={onStart}>
          Start this plan
        </button>
      </>
    ) : null}
    {notKept ? <p role="status">{PLAN_NOT_KEPT_NOTE}</p> : null}
  </div>
);

/**
 * The planner. Shows a kept plan of the token when there is one. Otherwise shows the two choices when the amount does not fit
 * what the destination can release now, and nothing else.
 *
 * @param props The token, amount, destination and storage. See {@link TransferPlannerProps}.
 */
export const TransferPlanner = (props: TransferPlannerProps) => {
  const { token, amount, tokens, destination, storage, onFillAmount } = props;
  const { pair, now } = useServices();
  const [choice, setChoice] = useState<Choice>(null);
  const [notKept, setNotKept] = useState(false);
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const target = token === null ? null : counterpartOf(token, tokens, pair);
  const reading = useQueueReading(destination.chainId, target?.address ?? null, { enabled: amount !== null && amount > 0n });
  if (token === null || target === null) return null;
  const clock = now();
  const kept = findLivePlan(storage, planKeyOf({ tokenAddress: target.address, destinationChainId: destination.chainId }), clock);
  if (kept !== null) return <KeptPlan plan={kept} storage={storage} clock={clock} onFillAmount={onFillAmount} onChange={refresh} />;
  const queue: QueueReading | null = reading.data ?? null;
  if (amount === null || queue === null) return null;
  // A young token has no limit, so there is nothing to plan and no line to show.
  if (queue.shareBps === UNCAPPED_SHARE_BPS) return null;
  const windowAllowance = scheduledWindowAllowance({ base: queue.base, shrinking: !queue.isCopy, firstRelayAt: queue.firstRelayAt, floorBps: queue.floorBps, windowSeconds: queue.windowSeconds, now: BigInt(clock) });
  const plan = planTransfer({ amount, allowanceNow: queue.allowanceNow, queuedAhead: queue.total, base: queue.base, shareBps: queue.shareBps, windowAllowance });
  if (plan === null) return null;
  // The amounts are in the token the user sends; the destination token is only where the queue is read.
  const sent = { symbol: token.symbol, decimals: token.decimals };
  const copy: PlanCopyInput = { plan, token: sent, destinationName: destination.name, queueEntries: Number(queue.length), windowSeconds: Number(queue.windowSeconds) };
  const start = (): void => {
    const saved = saveStoredPlan(storage, storedPlanOf({ tokenAddress: target.address, symbol: sent.symbol, decimals: sent.decimals, destinationChainId: destination.chainId, amount: plan.amount, pieces: plan.split.pieces, windowSeconds: copy.windowSeconds, now: clock }), clock);
    setNotKept(!saved);
    refresh();
  };
  return (
    <section className="zb-verdict" style={PLANNER_BLOCK_STYLE} data-testid="transfer-planner">
      <p data-testid="planner-status">{planStatusLine({ destinationName: destination.name, token: sent, reading: queue, now: clock })}</p>
      <div role="group" aria-label="How to send this amount">
        <button type="button" className="zb-pill" aria-pressed={choice === "at-once"} data-testid="choice-at-once" onClick={() => setChoice("at-once")}>
          {CHOICE_LABELS.atOnce}
        </button>
        <button type="button" className="zb-pill" aria-pressed={choice === "split"} data-testid="choice-split" onClick={() => setChoice("split")}>
          {CHOICE_LABELS.split}
        </button>
      </div>
      {choice === "at-once" ? (
        <div data-testid="choice-at-once-detail">
          {sendAtOnceLines(copy).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}
      {choice === "split" ? <SplitChoice plan={plan} copy={copy} notKept={notKept} onStart={start} /> : null}
    </section>
  );
};
