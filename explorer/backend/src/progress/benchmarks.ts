/**
 * How long each step of the pipeline took over a window: the prover's own timings, the board post, the time from the
 * board to the light client update on chain, and from the send to the delivery. Owner, 2026-11-01: "i look forward to
 * seeing actual timing from bridges and proofs being generated."
 */
import { PROOF_DIRECTIONS, type ProofDirection } from "@zk-bridge/shared";
import type { Job } from "../requests/jobs.ts";
import { statOf, type JobTiming, type Stat } from "../requests/timings.ts";
import type { HeadUpdate, IndexedMessage } from "./indexer.ts";

/** The steps, in the order of a transfer. */
export const BENCHMARK_STEPS = ["workerWait", "remote", "workerQueue", "workerProve", "total", "webhookToBoard", "boardPost", "proofToOnChain", "coveredToDelivered", "sentToDelivered"] as const;

/** One step. */
export type BenchmarkStep = (typeof BENCHMARK_STEPS)[number];

/** The shortest and longest window, in seconds, and the default. */
export const WINDOW_LIMITS = { minimum: 3_600, maximum: 30 * 86_400, fallback: "24h" } as const;

/** One day, in milliseconds. */
export const DAY_MILLISECONDS = 86_400_000;

/** The steps of a daily series: the ones that tell the wait story, from the message sent to its delivery. */
export const DAILY_STEPS = ["sentToDelivered", "total", "workerWait", "workerProve"] as const;

/** One step of a daily series. */
export type DailyStep = (typeof DAILY_STEPS)[number];

/**
 * One UTC day of a daily series. `day` is where the day starts, in ms since 1970. A day with no samples holds a stat with
 * null quantiles, so a day without a transfer reads as a gap and never as zero.
 */
export type DailyPoint = { readonly day: number; readonly byDirection: Readonly<Record<ProofDirection, Readonly<Record<DailyStep, Stat>>>> };

/** Parses `30m`, `24h` or `7d` into seconds, or null when it is not one or lies outside the limits. */
export function parseWindow(text: string): number | null {
  const match = /^(\d{1,5})([mhd])$/.exec(text);
  if (match === null) return null;
  const seconds = Number(match[1]) * { m: 60, h: 3_600, d: 86_400 }[match[2] as "m" | "h" | "d"];
  return seconds >= WINDOW_LIMITS.minimum && seconds <= WINDOW_LIMITS.maximum ? seconds : null;
}

/** One proof of the window, for the table of recent proofs. Times in ms since 1970, durations in ms. */
export type RecentProof = {
  readonly jobId: string;
  readonly direction: ProofDirection;
  readonly startSlot: number | null;
  readonly newSlot: number | null;
  readonly provedAt: number | null;
  readonly waitWorkerMs: number | null;
  readonly coldWorker: boolean | null;
  readonly remoteMs: number | null;
  readonly workerProveMs: number | null;
  readonly totalMs: number | null;
  readonly grindMs: number | null;
  readonly boardPostedAt: number | null;
  readonly onChainAt: number | null;
  readonly endpoint: string | null;
  readonly workerGpu: string | null;
};

/** The answer of `GET /benchmarks`. */
export type Benchmarks = {
  readonly window: string;
  readonly windowSeconds: number;
  readonly from: number;
  readonly to: number;
  readonly steps: Readonly<Record<BenchmarkStep, Stat>>;
  readonly byDirection: Readonly<Record<ProofDirection, Readonly<Record<BenchmarkStep, Stat>>>>;
  /** The newest proofs of the window, newest first, at most {@link RECENT_LIMIT}. */
  readonly recent: readonly RecentProof[];
  /** Whether the chain indexer answered: without it the on-chain and delivery steps are empty. */
  readonly indexer: "ok" | "unavailable";
  /** With `bucket=day` only: one point per UTC day of the window, oldest first. */
  readonly daily?: readonly DailyPoint[];
};

/** How many proofs `recent` lists. */
export const RECENT_LIMIT = 20;

/** Input of {@link buildBenchmarks}. */
export type BenchmarkInput = {
  readonly window: string;
  readonly windowSeconds: number;
  readonly now: number;
  /** The timings of the window, newest first. */
  readonly timings: readonly JobTiming[];
  readonly jobOf: (jobId: string) => Job | null;
  /** Per direction: the head updates of its destination chain, and its delivered messages. Null when the indexer failed. */
  readonly indexer: Readonly<Record<ProofDirection, { readonly headUpdates: readonly HeadUpdate[]; readonly delivered: readonly IndexedMessage[] }>> | null;
  /** `"day"` adds the daily series. */
  readonly bucket?: "day";
};

const difference = (later: number | null | undefined, earlier: number | null | undefined): number | null =>
  later == null || earlier == null || later < earlier ? null : later - earlier;

/**
 * When the light client stored this proof's own head: the earliest update of exactly its new slot, in ms since 1970.
 *
 * A later head that merely covers the slot is not this proof landing. Matching "the first update at or past the slot"
 * put a proof whose own update is missing (deduplicated on the board, or posted to a light client that has since been
 * redeployed and is no longer indexed) on the next head the runner posted, hours or days later: on 2026-11-08 that read
 * proofToOnChain as a 52 h median over 7 d, when each proof lands seconds after its board post.
 */
function onChainAt(updates: readonly HeadUpdate[], newSlot: number | null): number | null {
  if (newSlot === null) return null;
  let first: HeadUpdate | null = null;
  for (const update of updates) if (update.slot === newSlot && (first === null || update.timestamp < first.timestamp)) first = update;
  return first === null ? null : first.timestamp * 1000;
}

/** The delivered messages of a direction (or of every direction) that were delivered from `from` on. */
function deliveredOf(input: BenchmarkInput, direction: ProofDirection | null, from: number): readonly IndexedMessage[] {
  if (input.indexer === null) return [];
  const indexer = input.indexer;
  return (direction === null ? PROOF_DIRECTIONS : [direction]).flatMap((one) => indexer[one].delivered.filter((message) => message.delivered !== null && message.delivered.timestamp * 1000 >= from));
}

/** One measured value of a daily step: when it happened, in ms since 1970, and its duration in ms, null when not measured. */
type DailySample = { readonly at: number; readonly ms: number | null };

/** The start of the UTC day that holds `at` (ms since 1970). */
const dayStartOf = (at: number): number => Math.floor(at / DAY_MILLISECONDS) * DAY_MILLISECONDS;

/** The samples of each daily step of one direction. A step is dated by the moment that ends it: the delivery or the proof. */
function dailySamplesOf(input: BenchmarkInput, direction: ProofDirection, from: number): Record<DailyStep, readonly DailySample[]> {
  const proved = input.timings.filter((timing) => timing.direction === direction && timing.provedAt !== null);
  const provedSamples = (duration: (timing: JobTiming) => number | null): DailySample[] => proved.map((timing) => ({ at: timing.provedAt as number, ms: duration(timing) }));
  const sentToDelivered = deliveredOf(input, direction, from).map((message) => {
    const deliveredAt = (message.delivered as { timestamp: number }).timestamp * 1000;
    return { at: deliveredAt, ms: difference(deliveredAt, message.sent === null ? null : message.sent.timestamp * 1000) };
  });
  return {
    sentToDelivered,
    total: provedSamples((timing) => timing.totalMs),
    workerWait: provedSamples((timing) => timing.waitWorkerMs),
    workerProve: provedSamples((timing) => timing.workerProveMs),
  };
}

/** The daily series of a window: every UTC day from the day of `from` to the day of `now`, with gaps where nothing was measured. */
function buildDaily(input: BenchmarkInput, from: number): readonly DailyPoint[] {
  const samples = Object.fromEntries(PROOF_DIRECTIONS.map((direction) => [direction, dailySamplesOf(input, direction, from)])) as Record<ProofDirection, Record<DailyStep, readonly DailySample[]>>;
  const days = Array.from({ length: (dayStartOf(input.now) - dayStartOf(from)) / DAY_MILLISECONDS + 1 }, (_, index) => dayStartOf(from) + index * DAY_MILLISECONDS);
  return days.map((day) => ({
    day,
    byDirection: Object.fromEntries(
      PROOF_DIRECTIONS.map((direction) => [
        direction,
        Object.fromEntries(DAILY_STEPS.map((step) => [step, statOf(samples[direction][step].filter((sample) => dayStartOf(sample.at) === day).map((sample) => sample.ms))])),
      ]),
    ) as Record<ProofDirection, Record<DailyStep, Stat>>,
  }));
}

/** Builds the benchmarks of a window. */
export function buildBenchmarks(input: BenchmarkInput): Benchmarks {
  const from = input.now - input.windowSeconds * 1000;
  const recent: RecentProof[] = input.timings.map((timing) => {
    const job = input.jobOf(timing.jobId);
    const startSlot = job?.startSlot == null ? null : Number(job.startSlot);
    const newSlot = job?.newSlot == null ? null : Number(job.newSlot);
    return {
      jobId: timing.jobId,
      direction: timing.direction,
      startSlot,
      newSlot,
      provedAt: timing.provedAt,
      waitWorkerMs: timing.waitWorkerMs,
      coldWorker: timing.notReadyCount === null ? null : timing.notReadyCount > 0,
      remoteMs: timing.remoteMs,
      workerProveMs: timing.workerProveMs,
      totalMs: timing.totalMs,
      grindMs: timing.grindMs,
      boardPostedAt: timing.boardPostedAt,
      onChainAt: input.indexer === null ? null : onChainAt(input.indexer[timing.direction].headUpdates, newSlot),
      endpoint: timing.endpoint,
      workerGpu: timing.workerGpu,
    };
  });
  const stepsOf = (direction: ProofDirection | null): Record<BenchmarkStep, Stat> => {
    const timings = input.timings.filter((timing) => direction === null || timing.direction === direction);
    const proofs = recent.filter((proof) => direction === null || proof.direction === direction);
    const delivered = deliveredOf(input, direction, from);
    return {
      workerWait: statOf(timings.map((timing) => timing.waitWorkerMs)),
      remote: statOf(timings.map((timing) => timing.remoteMs)),
      workerQueue: statOf(timings.map((timing) => timing.workerQueueMs)),
      workerProve: statOf(timings.map((timing) => timing.workerProveMs)),
      total: statOf(timings.map((timing) => timing.totalMs)),
      webhookToBoard: statOf(timings.map((timing) => difference(timing.boardPostedAt, timing.webhookStoredAt))),
      boardPost: statOf(timings.map((timing) => timing.grindMs)),
      proofToOnChain: statOf(proofs.map((proof) => difference(proof.onChainAt, proof.boardPostedAt))),
      coveredToDelivered: statOf(delivered.map((message) => difference((message.delivered as { timestamp: number }).timestamp * 1000, message.covered?.timestamp == null ? null : message.covered.timestamp * 1000))),
      sentToDelivered: statOf(delivered.map((message) => difference((message.delivered as { timestamp: number }).timestamp * 1000, message.sent === null ? null : message.sent.timestamp * 1000))),
    };
  };
  return {
    window: input.window,
    windowSeconds: input.windowSeconds,
    from,
    to: input.now,
    steps: stepsOf(null),
    byDirection: Object.fromEntries(PROOF_DIRECTIONS.map((direction) => [direction, stepsOf(direction)])) as Record<ProofDirection, Record<BenchmarkStep, Stat>>,
    recent: recent.slice(0, RECENT_LIMIT),
    indexer: input.indexer === null ? "unavailable" : "ok",
    ...(input.bucket === "day" ? { daily: buildDaily(input, from) } : {}),
  };
}
