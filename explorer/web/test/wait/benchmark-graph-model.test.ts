import { describe, expect, it } from "vitest";
import {
  barHeightOf,
  barScaleOf,
  durationLabel,
  logYOf,
  longestWaitOf,
  pathWithGaps,
  updateBarsOf,
  recordedDaysOf,
  waitDaysOf,
  waitScaleOf,
  waitSummaryOf,
  type DailyBenchmarks,
  type DayReading,
  type RecentProof,
  type UpdateBar,
} from "../../src/wait/benchmark-graph-model";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DAY_ONE = Date.UTC(2026, 11, 29);

const stat = (count: number, medianMs: number | null, p90Ms: number | null) => ({ count, medianMs, p90Ms });
const none = stat(0, null, null);
const steps = (sentToDelivered: ReturnType<typeof stat>) => ({ sentToDelivered, total: none, workerWait: none, workerProve: none });
const dayOf = (index: number, firstToSecond: ReturnType<typeof stat>, secondToFirst = none) => ({
  day: DAY_ONE + index * DAY,
  byDirection: { "first-to-second": steps(firstToSecond), "second-to-first": steps(secondToFirst) },
});
/** Four days: a normal day, a day with no delivery, a stall of three deliveries up to nine days, and another empty day. */
const STALL: DailyBenchmarks = [dayOf(0, stat(1, HOUR, HOUR)), dayOf(1, none), dayOf(2, stat(3, 9 * DAY, 9 * DAY)), dayOf(3, none)];

describe("recordedDaysOf", () => {
  it("drops the days before the first recorded delivery in either direction, and keeps later empty days", () => {
    const daily: DailyBenchmarks = [dayOf(0, none), dayOf(1, none), dayOf(2, none, stat(2, HOUR, HOUR)), dayOf(3, none), dayOf(4, stat(1, HOUR, HOUR))];
    expect(recordedDaysOf(daily).map((point) => point.day)).toEqual([DAY_ONE + 2 * DAY, DAY_ONE + 3 * DAY, DAY_ONE + 4 * DAY]);
  });

  it("gives no day when no delivery is recorded at all", () => {
    expect(recordedDaysOf([dayOf(0, none), dayOf(1, none)])).toEqual([]);
  });
});

const proof = (jobId: string, overrides: Partial<RecentProof> = {}): RecentProof => ({
  jobId,
  direction: "first-to-second",
  startSlot: 1,
  newSlot: 2,
  provedAt: 1_000,
  waitWorkerMs: 60_000,
  coldWorker: null,
  remoteMs: null,
  workerProveMs: 30_000,
  totalMs: null,
  grindMs: null,
  boardPostedAt: null,
  onChainAt: null,
  endpoint: null,
  workerGpu: null,
  ...overrides,
});

describe("the wait axis of the graph", () => {
  it("runs from a minute to the first tick at or above the longest wait, and at least to ten minutes", () => {
    expect(waitScaleOf(5 * MINUTE)).toEqual({ ticks: [MINUTE, 10 * MINUTE], top: 10 * MINUTE });
    expect(waitScaleOf(2 * HOUR)).toEqual({ ticks: [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR], top: 6 * HOUR });
    expect(waitScaleOf(9 * DAY).top).toBe(30 * DAY);
  });

  it("puts a wait past the last tick on the top line", () => {
    expect(waitScaleOf(100 * DAY).top).toBe(30 * DAY);
  });

  it("places a wait on a log axis: the geometric middle of a minute and thirty days sits at the middle", () => {
    const scale = waitScaleOf(30 * DAY);
    const middle = Math.sqrt(MINUTE * 30 * DAY);
    expect(logYOf(middle, scale, { top: 0, height: 100 })).toBeCloseTo(50, 6);
    expect(logYOf(30 * DAY, scale, { top: 0, height: 100 })).toBe(0);
  });

  it("clamps a wait under a minute to the bottom line, so it is never drawn below the axis", () => {
    expect(logYOf(5_000, waitScaleOf(30 * DAY), { top: 10, height: 100 })).toBe(110);
  });
});

describe("the path of a line with gaps", () => {
  it("starts a new run after each gap, so a day without samples breaks the line", () => {
    expect(pathWithGaps([[1, 2], [3, 4], null, [5, 6]])).toBe("M1.0,2.0 L3.0,4.0 M5.0,6.0");
    expect(pathWithGaps([[1, 2], null, [3, 4]])).toBe("M1.0,2.0 M3.0,4.0");
    expect(pathWithGaps([null, null])).toBe("");
  });
});

describe("the words for a duration", () => {
  it("says the unit in full, singular for one and plural otherwise", () => {
    expect(durationLabel(45_000)).toBe("45 seconds");
    expect(durationLabel(MINUTE)).toBe("1 minute");
    expect(durationLabel(10 * MINUTE)).toBe("10 minutes");
    expect(durationLabel(90 * MINUTE)).toBe("1.5 hours");
    expect(durationLabel(DAY)).toBe("1 day");
    expect(durationLabel(3 * DAY)).toBe("3 days");
  });
});

describe("the daily readings and their summary", () => {
  it("reads each direction's median and 90th percentile per day, with a gap where the day had none", () => {
    expect(waitDaysOf(STALL, "first-to-second")).toEqual([
      { day: DAY_ONE, median: HOUR, p90: HOUR },
      { day: DAY_ONE + DAY, median: null, p90: null },
      { day: DAY_ONE + 2 * DAY, median: 9 * DAY, p90: 9 * DAY },
      { day: DAY_ONE + 3 * DAY, median: null, p90: null },
    ]);
  });

  it("finds the longest wait of some readings, or none when no day has one", () => {
    expect(longestWaitOf(waitDaysOf(STALL, "first-to-second"))).toBe(9 * DAY);
    expect(longestWaitOf(waitDaysOf(STALL, "second-to-first"))).toBeNull();
  });

  it("counts the days without a delivery and names the slowest 90th percentile", () => {
    expect(waitSummaryOf(waitDaysOf(STALL, "first-to-second"))).toEqual({ daysWithoutDelivery: 2, slowest: { day: DAY_ONE + 2 * DAY, p90: 9 * DAY } });
  });

  it("keeps the slowest day when a faster one comes after it, and skips a day without a 90th percentile", () => {
    const readings: DayReading[] = [
      { day: 1, median: 5, p90: 5 },
      { day: 2, median: 3, p90: 3 },
      { day: 3, median: null, p90: null },
      { day: 4, median: 9, p90: 9 },
    ];
    expect(waitSummaryOf(readings).slowest).toEqual({ day: 4, p90: 9 });
    expect(waitSummaryOf(readings.slice(0, 2)).slowest).toEqual({ day: 1, p90: 5 });
    expect(waitSummaryOf(waitDaysOf(STALL, "second-to-first")).slowest).toBeNull();
  });
});

describe("the bars of the recent updates", () => {
  it("lists the oldest on the left, since the backend lists the newest first, and keeps a missing part as missing", () => {
    const bars = updateBarsOf([proof("newest", { waitWorkerMs: null, workerProveMs: 5_000 }), proof("oldest", { direction: "second-to-first" })]);
    expect(bars.map((bar) => bar.jobId)).toEqual(["oldest", "newest"]);
    expect(bars[1]).toEqual({ jobId: "newest", direction: "first-to-second", provedAt: 1_000, waitMilliseconds: null, provingMilliseconds: 5_000 });
    expect(bars[0]?.direction).toBe("second-to-first");
  });

  it("adds the wait and the proving of a bar, and counts a missing part as nothing", () => {
    const bar = (waitMilliseconds: number | null, provingMilliseconds: number | null): UpdateBar => ({ jobId: "x", direction: "first-to-second", provedAt: null, waitMilliseconds, provingMilliseconds });
    expect(barHeightOf(bar(60_000, 30_000))).toBe(90_000);
    expect(barHeightOf(bar(null, 30_000))).toBe(30_000);
    expect(barHeightOf(bar(60_000, null))).toBe(60_000);
  });

  it("scales the bars to round durations from zero that reach the tallest bar, and a bar past a day sits on the top", () => {
    // 90 seconds in all: the first round top at or above it is two minutes, cut into quarters.
    expect(barScaleOf([{ jobId: "x", direction: "first-to-second", provedAt: null, waitMilliseconds: 60_000, provingMilliseconds: 30_000 }])).toEqual({ ticks: [0, 30_000, 60_000, 90_000, 120_000], top: 120_000 });
    expect(barScaleOf([]).top).toBe(60_000);
    expect(barScaleOf([{ jobId: "x", direction: "first-to-second", provedAt: null, waitMilliseconds: 40 * 86_400_000, provingMilliseconds: null }]).top).toBe(86_400_000);
  });
});
