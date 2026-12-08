/**
 * The transfer plans that a user started, kept in the local storage of this browser. A plan is a list of pieces, one per
 * window, made from a transfer that the destination could not release at once (see `planTransfer` in `@zkb/data`). The plan
 * records which pieces the user has marked as sent. It never sends anything, and it never blocks a send.
 *
 * Storage can be absent or can throw (a private window, blocked site data). Then a plan is kept in nothing, reads find no
 * plan, and a save reports that it did not keep the plan.
 */
import type { PlanPiece } from "@zkb/data";

/** The part of `Storage` that the plans use. */
export type PlanStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The key of the plans in the storage: one JSON list for all of them. */
export const PLAN_STORAGE_KEY = "zk-bridge-explorer.transfer-plans";

/** A plan is kept this many windows after its last piece was due, so a missed day does not end it at once. */
export const PLAN_GRACE_WINDOWS = 14;

/** One stored piece. The amount is a decimal string of base units, because a JSON number cannot hold it exactly. */
export type StoredPiece = { readonly dayOffset: number; readonly amount: string };

/** A plan as it is kept. The key names the token and the destination chain, so one plan exists per pair of them. */
export type StoredPlan = {
  readonly key: string;
  readonly tokenAddress: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly destinationChainId: number;
  /** The whole amount, as a decimal string of base units. */
  readonly amount: string;
  /** The length of a window in seconds, as it was when the plan was made. */
  readonly windowSeconds: number;
  /** Unix seconds when the plan was made. Piece day offsets count from its window. */
  readonly createdAt: number;
  readonly pieces: readonly StoredPiece[];
  /** How many pieces, from the first, the user has marked as sent. */
  readonly sentCount: number;
};

/** What the next piece of a plan is, and when it is due. */
export type NextPiece = {
  /** The piece, with its amount as a decimal string of base units. */
  readonly piece: StoredPiece;
  /** True when the piece is due in the current window. */
  readonly dueNow: boolean;
  /** How many windows until the piece is due: 0 when it is due now. */
  readonly windowsUntilDue: number;
};

/**
 * The key of the plan for a token to a destination chain.
 *
 * @param input.tokenAddress The token's address on the source chain (lower-cased in the key).
 * @param input.destinationChainId The destination chain.
 */
export const planKeyOf = (input: { readonly tokenAddress: string; readonly destinationChainId: number }): string =>
  `${input.destinationChainId}:${input.tokenAddress.toLowerCase()}`;

/**
 * The local storage of this page, or null when the browser refuses it.
 */
export const browserPlanStorage = (): PlanStorage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

const isStoredPiece = (value: unknown): value is StoredPiece => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.dayOffset === "number" && typeof candidate.amount === "string";
};

const isStoredPlan = (value: unknown): value is StoredPlan => {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.key === "string" &&
    typeof candidate.tokenAddress === "string" &&
    typeof candidate.symbol === "string" &&
    typeof candidate.decimals === "number" &&
    typeof candidate.destinationChainId === "number" &&
    typeof candidate.amount === "string" &&
    typeof candidate.windowSeconds === "number" &&
    typeof candidate.createdAt === "number" &&
    Array.isArray(candidate.pieces) &&
    candidate.pieces.every(isStoredPiece) &&
    typeof candidate.sentCount === "number"
  );
};

const readText = (storage: PlanStorage | null): string | null => {
  try {
    return storage?.getItem(PLAN_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
};

/**
 * Writes the list of plans. Returns false when there is no storage or the browser refused the write.
 *
 * @param storage The storage, or null.
 * @param plans The whole list.
 */
const writeAll = (storage: PlanStorage | null, plans: readonly StoredPlan[]): boolean => {
  if (storage === null) return false;
  try {
    storage.setItem(PLAN_STORAGE_KEY, JSON.stringify(plans));
    return true;
  } catch {
    return false;
  }
};

/**
 * Every plan in the storage that reads as a plan. Text that is not a list of plans gives none.
 *
 * @param storage The storage, or null.
 */
export const readStoredPlans = (storage: PlanStorage | null): readonly StoredPlan[] => {
  const text = readText(storage);
  if (text === null) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.filter(isStoredPlan) : [];
  } catch {
    return [];
  }
};

/**
 * The window that a time falls in, counted from the window of another time: 0 in the window the plan was made, 1 in the next.
 *
 * @param now Unix seconds now.
 * @param createdAt Unix seconds of the plan.
 * @param windowSeconds The window length in seconds.
 */
export const windowOffsetOf = (now: number, createdAt: number, windowSeconds: number): number =>
  Math.floor(now / windowSeconds) - Math.floor(createdAt / windowSeconds);

/**
 * True when a plan is past its grace: more windows have passed than its last piece needs, plus {@link PLAN_GRACE_WINDOWS}.
 *
 * @param plan The plan.
 * @param now Unix seconds now.
 */
export const isPlanExpired = (plan: StoredPlan, now: number): boolean => {
  const lastDayOffset = plan.pieces.reduce((latest, piece) => Math.max(latest, piece.dayOffset), 0);
  return windowOffsetOf(now, plan.createdAt, plan.windowSeconds) > lastDayOffset + PLAN_GRACE_WINDOWS;
};

/**
 * The next piece of a plan that the user has not marked as sent, and when it is due. Null when every piece is marked sent.
 *
 * @param plan The plan.
 * @param now Unix seconds now.
 */
export const nextPieceOf = (plan: StoredPlan, now: number): NextPiece | null => {
  const piece = plan.pieces.at(plan.sentCount);
  if (piece === undefined) return null;
  const windowsUntilDue = Math.max(0, piece.dayOffset - windowOffsetOf(now, plan.createdAt, plan.windowSeconds));
  return { piece, dueNow: windowsUntilDue === 0, windowsUntilDue };
};

/**
 * The plan for a token, if one is kept and has not expired. It reads only; an expired plan is left for the next write.
 *
 * @param storage The storage, or null.
 * @param key The plan key (see {@link planKeyOf}).
 * @param now Unix seconds now.
 */
export const findLivePlan = (storage: PlanStorage | null, key: string, now: number): StoredPlan | null =>
  readStoredPlans(storage).find((plan) => plan.key === key && !isPlanExpired(plan, now)) ?? null;

/**
 * Keeps a new plan in place of any earlier plan for the same token and chain, and drops every expired plan.
 *
 * @param storage The storage, or null.
 * @param plan The plan to keep.
 * @param now Unix seconds now.
 * @returns True when the browser kept the plan.
 */
export const saveStoredPlan = (storage: PlanStorage | null, plan: StoredPlan, now: number): boolean => {
  const others = readStoredPlans(storage).filter((stored) => stored.key !== plan.key && !isPlanExpired(stored, now));
  return writeAll(storage, [...others, plan]);
};

/**
 * Changes one kept plan, if it exists. Expired plans are dropped on the same write.
 *
 * @param storage The storage, or null.
 * @param key The plan key.
 * @param change The change, applied to the plan.
 * @param now Unix seconds now.
 */
const changeStoredPlan = (storage: PlanStorage | null, key: string, change: (plan: StoredPlan) => StoredPlan, now: number): boolean => {
  const kept = readStoredPlans(storage).filter((plan) => !isPlanExpired(plan, now));
  return writeAll(storage, kept.map((plan) => (plan.key === key ? change(plan) : plan)));
};

/**
 * Marks the next piece of a plan as sent. It never goes past the last piece.
 *
 * @param storage The storage, or null.
 * @param key The plan key.
 * @param now Unix seconds now.
 */
export const markNextPieceSent = (storage: PlanStorage | null, key: string, now: number): boolean =>
  changeStoredPlan(storage, key, (plan) => ({ ...plan, sentCount: Math.min(plan.sentCount + 1, plan.pieces.length) }), now);

/**
 * Drops a plan. The pieces that were sent stay sent: only the schedule is forgotten.
 *
 * @param storage The storage, or null.
 * @param key The plan key.
 * @param now Unix seconds now.
 */
export const dropStoredPlan = (storage: PlanStorage | null, key: string, now: number): boolean => {
  const kept = readStoredPlans(storage).filter((plan) => plan.key !== key && !isPlanExpired(plan, now));
  return writeAll(storage, kept);
};

/**
 * The stored form of a split plan, made from the pieces of the planner.
 *
 * @param input The token, the chain, the whole amount, the pieces and the clock.
 */
export const storedPlanOf = (input: {
  readonly tokenAddress: string;
  readonly symbol: string;
  readonly decimals: number;
  readonly destinationChainId: number;
  readonly amount: bigint;
  readonly pieces: readonly PlanPiece[];
  readonly windowSeconds: number;
  readonly now: number;
}): StoredPlan => ({
  key: planKeyOf(input),
  tokenAddress: input.tokenAddress,
  symbol: input.symbol,
  decimals: input.decimals,
  destinationChainId: input.destinationChainId,
  amount: input.amount.toString(),
  windowSeconds: input.windowSeconds,
  createdAt: input.now,
  pieces: input.pieces.map((piece) => ({ dayOffset: piece.dayOffset, amount: piece.amount.toString() })),
  sentCount: 0,
});
