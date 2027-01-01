/**
 * The pure model of the two timing graphs on Explore: the wait per day, on a log scale so that one multi-day stall does not
 * flatten the normal days, and the recent light-client updates, each split into its wait for a worker and its proving. All
 * the arithmetic (scales, ticks, paths, the summary) lives here, so the view only draws what it returns.
 */
import type { ProofDirection } from "@zk-bridge/shared";
import type { BackendClient } from "@zk-bridge/shared/backend-client";
import { formatNumber } from "../actions/tip-cost-chart-model";

/** The backend's answer of `benchmarks`, as the client types it. */
type Benchmarks = Awaited<ReturnType<BackendClient["benchmarks"]>>;

/** The backend's daily series for the timing graphs. */
export type DailyBenchmarks = NonNullable<Benchmarks["daily"]>;

/** One proof of the recent list, as the backend answers it. */
export type RecentProof = Benchmarks["recent"][number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The size of the drawing, in drawing units. */
export const GRAPH_FRAME = { width: 520, height: 180, left: 72, right: 12, top: 12, bottom: 28 } as const;

/** The ticks of the wait axis, in milliseconds. The axis starts at the first tick and stops at the first one at or above the longest wait. */
export const WAIT_TICKS: readonly number[] = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY];

/** The last tick: a wait past it sits on the top line. */
const LONGEST_TICK = 30 * DAY;

/** The axis never stops below this, so a log scale always has room. */
const SHORTEST_TOP = 10 * MINUTE;

/** A log axis: the ticks to label and the top it stops at. */
export type WaitScale = { readonly ticks: readonly number[]; readonly top: number };

/**
 * The log axis of the waits, from a minute to the first tick at or above the longest value. A value past the last tick
 * sits on the top line.
 *
 * @param longestMilliseconds The longest wait to show, in milliseconds.
 */
export const waitScaleOf = (longestMilliseconds: number): WaitScale => {
  const wanted = Math.max(longestMilliseconds, SHORTEST_TOP);
  const top = WAIT_TICKS.find((tick) => tick >= wanted) ?? LONGEST_TICK;
  return { ticks: WAIT_TICKS.filter((tick) => tick <= top), top };
};

/**
 * The height of a wait on the log axis. A wait under a minute sits on the bottom line, and one past the top on the top line.
 *
 * @param milliseconds The wait.
 * @param scale The axis.
 * @param plot The top and height of the plotted area.
 */
export const logYOf = (milliseconds: number, scale: WaitScale, plot: { readonly top: number; readonly height: number }): number => {
  const clamped = Math.min(scale.top, Math.max(MINUTE, milliseconds));
  const fraction = (Math.log(clamped) - Math.log(MINUTE)) / (Math.log(scale.top) - Math.log(MINUTE));
  return plot.top + plot.height * (1 - fraction);
};

/**
 * The path through the points, with a break wherever a point is null: a day without samples must not join its neighbours.
 *
 * @param points The points in order, or null for a gap.
 */
export const pathWithGaps = (points: readonly (readonly [number, number] | null)[]): string => {
  let previousWasPoint = false;
  const commands: string[] = [];
  for (const point of points) {
    if (point === null) {
      previousWasPoint = false;
      continue;
    }
    commands.push(`${previousWasPoint ? "L" : "M"}${point[0].toFixed(1)},${point[1].toFixed(1)}`);
    previousWasPoint = true;
  }
  return commands.join(" ");
};

/** The median and the 90th percentile of one day's wait. Null on a day without samples. */
export type DayReading = { readonly day: number; readonly median: number | null; readonly p90: number | null };

/**
 * The daily waits of one direction, from the message sent to its delivery.
 *
 * @param daily The daily series.
 * @param direction The direction.
 */
export const waitDaysOf = (daily: DailyBenchmarks, direction: ProofDirection): readonly DayReading[] =>
  daily.map((point) => {
    const stat = point.byDirection[direction].sentToDelivered;
    return { day: point.day, median: stat.medianMs, p90: stat.p90Ms };
  });

/**
 * The daily series from the first day with a recorded delivery in either direction. Days before it fall before the
 * backend began to record deliveries, so drawing them as gaps would claim that nothing was delivered.
 *
 * @param daily The daily series, oldest first.
 */
const RECORDED_DIRECTIONS: readonly ProofDirection[] = ["first-to-second", "second-to-first"];

export const recordedDaysOf = (daily: DailyBenchmarks): DailyBenchmarks => {
  const first = daily.findIndex((point) => RECORDED_DIRECTIONS.some((direction) => point.byDirection[direction].sentToDelivered.count > 0));
  return first === -1 ? [] : daily.slice(first);
};

/** The longest wait of some readings, in milliseconds, or null when no day has one. */
export const longestWaitOf = (readings: readonly DayReading[]): number | null => {
  const values = readings.flatMap((reading) => [reading.median, reading.p90]).filter((value): value is number => value !== null);
  return values.length === 0 ? null : Math.max(...values);
};

/** What the words under a direction's graph say: the days without a delivery, and the slowest day. */
export type WaitSummary = { readonly daysWithoutDelivery: number; readonly slowest: { readonly day: number; readonly p90: number } | null };

/**
 * The summary of one direction's daily waits.
 *
 * @param readings The daily waits of the direction, oldest first.
 */
export const waitSummaryOf = (readings: readonly DayReading[]): WaitSummary => {
  const slowest = readings.reduce<WaitSummary["slowest"]>((worst, reading) => {
    if (reading.p90 === null) return worst;
    return worst === null || reading.p90 > worst.p90 ? { day: reading.day, p90: reading.p90 } : worst;
  }, null);
  return { daysWithoutDelivery: readings.filter((reading) => reading.median === null).length, slowest };
};

/** A duration in words for a label or a sentence: "45 seconds", "10 minutes", "1.5 hours", "3 days". */
export const durationLabel = (milliseconds: number): string => {
  if (milliseconds < MINUTE) return unitText(milliseconds / 1000, "second");
  if (milliseconds < HOUR) return unitText(milliseconds / MINUTE, "minute");
  if (milliseconds < DAY) return unitText(milliseconds / HOUR, "hour");
  return unitText(milliseconds / DAY, "day");
};

const unitText = (value: number, unit: string): string => `${formatNumber(value)} ${unit}${value === 1 ? "" : "s"}`;

/** One recent light-client update, as a bar: the wait for a worker to start, then the proving, in milliseconds. */
export type UpdateBar = {
  readonly jobId: string;
  readonly direction: ProofDirection;
  readonly provedAt: number | null;
  readonly waitMilliseconds: number | null;
  readonly provingMilliseconds: number | null;
};

/**
 * The bars of the recent updates, oldest on the left. The backend lists the newest first.
 *
 * @param recent The recent proofs, newest first.
 */
export const updateBarsOf = (recent: readonly RecentProof[]): readonly UpdateBar[] =>
  recent
    .slice()
    .reverse()
    .map((proof) => ({
      jobId: proof.jobId,
      direction: proof.direction,
      provedAt: proof.provedAt,
      waitMilliseconds: proof.waitWorkerMs,
      provingMilliseconds: proof.workerProveMs,
    }));

/** The height of a bar: its wait and its proving together. A missing part counts as nothing. */
export const barHeightOf = (bar: UpdateBar): number => (bar.waitMilliseconds ?? 0) + (bar.provingMilliseconds ?? 0);

/** The tops of the bar axis, in milliseconds: round durations. The axis is cut into quarters of its top. */
const BAR_TOPS: readonly number[] = [MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 30 * MINUTE, HOUR, 2 * HOUR, 6 * HOUR, 12 * HOUR, DAY];

/**
 * The linear axis of the bars: a round top at or above the tallest bar, with ticks at its quarters, so each label is a
 * readable time such as "2.5 minutes". A bar past a day sits on the top line.
 *
 * @param bars The bars.
 */
export const barScaleOf = (bars: readonly UpdateBar[]): { readonly ticks: readonly number[]; readonly top: number } => {
  const tallest = Math.max(1, ...bars.map(barHeightOf));
  const top = BAR_TOPS.find((candidate) => candidate >= tallest) ?? DAY;
  return { ticks: [0, 1, 2, 3, 4].map((quarter) => (top * quarter) / 4), top };
};
