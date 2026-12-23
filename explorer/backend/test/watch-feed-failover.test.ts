import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJsonGet, handoffSources, readHistoryFrom, type JsonGet } from "../src/keepalive/sources.ts";
import { MIN_PARTICIPANTS } from "../src/watch/decide.ts";
import { createFinalityFeed, type FinalityObservation } from "../src/watch/feed.ts";
import { memoryLogger } from "./support.ts";
import { fakeBeacon, finalityUpdate, flush } from "./watch-support.ts";

const FINALITY = "/eth/v1/beacon/light_client/finality_update";
const SLOT_MS = 12_000;
const SLOTS_PER_PERIOD = 8192;
const FIRST = "http://first.test";
const SECOND = "http://second.test";

type Beacon = ReturnType<typeof fakeBeacon>;

/** Two fake beacon nodes behind one fetch: each request goes to the node whose base it starts with. */
function twoBeacons() {
  const first = fakeBeacon(FIRST);
  const second = fakeBeacon(SECOND);
  const fetchFunction = ((input: string | URL | Request, init?: RequestInit) => (String(input).startsWith(FIRST) ? first : second).fetchFunction(input, init)) as typeof fetch;
  return { first, second, fetchFunction };
}

/** Starts a feed over the two nodes. `get` replaces the read of one node, for the failures a fake node cannot give. */
function startFeed(options: { first: Beacon; second: Beacon; fetchFunction: typeof fetch; sse?: boolean; failFirst?: JsonGet }) {
  const observations: FinalityObservation[] = [];
  const log = memoryLogger();
  const realGet = fetchJsonGet(options.fetchFunction);
  const feed = createFinalityFeed({
    chainId: 11155111,
    beaconUrls: [`${FIRST}/`, SECOND],
    minParticipants: MIN_PARTICIPANTS,
    sse: options.sse ?? false,
    pollMilliseconds: SLOT_MS,
    sseOpenTimeoutMilliseconds: 10_000,
    sseIdleMilliseconds: 3 * SLOT_MS + 5_000,
    sseRetryMilliseconds: { initial: 5_000, max: 20_000 },
    get: (url) => (url.startsWith(FIRST) && options.failFirst !== undefined ? options.failFirst(url) : realGet(url)),
    fetchFunction: () => options.fetchFunction,
    logger: log.logger,
    now: Date.now,
    onObservation: (observation) => observations.push(observation),
  });
  feed.start();
  const events = () => log.lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { feed, observations, named: (name: string) => events().filter((event) => event.event === name) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(1_000_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the finality feed over several beacon APIs", () => {
  it("moves to the second node when the first 404s the finality update, and logs the host that answered", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    second.set(FINALITY, finalityUpdate(320, 500));
    const run = startFeed({ first, second, fetchFunction, sse: true });
    await flush();
    expect(run.observations).toEqual([{ finalizedSlot: 320, signatureSlot: 385, participants: 500, source: "poll", receivedAt: 1_000_000_000 }]);
    expect(run.feed.state()).toEqual({ transport: "sse", mode: "light-client" });
    expect(run.named("watch_beacon_source_failed")).toEqual([expect.objectContaining({ chainId: 11155111, host: "first.test", answeredBy: "second.test" })]);
    expect(run.named("watch_beacon_source_answered")).toEqual([expect.objectContaining({ host: "second.test", position: 2 })]);
    expect(run.named("watch_beacon_read_failed")).toHaveLength(0);
    // The event stream follows the node that answered, and the node that failed gets no stream.
    expect(second.latest().topics).toBe("head,finalized_checkpoint,light_client_finality_update");
    expect(first.streams).toHaveLength(0);
    await run.feed.stop();
  });

  it("moves on when a node answers an unusable finality update, with a status other than 404", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    first.set(FINALITY, {}, 503);
    second.set(FINALITY, finalityUpdate(320, 500));
    const run = startFeed({ first, second, fetchFunction });
    await flush();
    expect(run.observations.map((observation) => observation.finalizedSlot)).toEqual([320]);
    expect(run.named("watch_beacon_source_failed")).toEqual([expect.objectContaining({ host: "first.test", error: expect.objectContaining({ message: "the beacon node answered 503 for the finality update" }) })]);
    await run.feed.stop();
  });

  it("moves on when a node sends a finality update in an unknown shape", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    first.set(FINALITY, { data: { nothing: true } });
    second.set(FINALITY, finalityUpdate(320, 500));
    const run = startFeed({ first, second, fetchFunction });
    await flush();
    expect(run.observations.map((observation) => observation.finalizedSlot)).toEqual([320]);
    expect(run.named("watch_beacon_source_failed")).toHaveLength(1);
    await run.feed.stop();
  });

  it("moves on when the first node errors, and when it times out", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    second.set(FINALITY, finalityUpdate(320, 500));
    const errors = startFeed({ first, second, fetchFunction, failFirst: () => Promise.reject(new TypeError("fetch failed")) });
    await flush();
    expect(errors.observations.map((observation) => observation.finalizedSlot)).toEqual([320]);
    expect(errors.named("watch_beacon_source_failed")).toEqual([expect.objectContaining({ error: expect.objectContaining({ message: "fetch failed" }) })]);
    await errors.feed.stop();

    const timeouts = startFeed({
      first,
      second,
      fetchFunction,
      failFirst: () => new Promise((_, reject) => setTimeout(() => reject(new Error("the read timed out")), 10_000)),
    });
    await vi.advanceTimersByTimeAsync(SLOT_MS);
    // The read of the next poll is still waiting on the first node: let its timeout run out before the feed stops.
    const stopping = timeouts.feed.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    await stopping;
    expect(timeouts.observations.map((observation) => observation.finalizedSlot)).toEqual([320]);
    expect(timeouts.named("watch_beacon_source_failed")).toEqual([expect.objectContaining({ error: expect.objectContaining({ message: "the read timed out" }) })]);
  });

  it("logs a failing node once, its recovery once, and the change of answer only when a later node answers", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    second.set(FINALITY, finalityUpdate(320, 500));
    const run = startFeed({ first, second, fetchFunction });
    await flush();
    await vi.advanceTimersByTimeAsync(SLOT_MS * 2);
    expect(run.named("watch_beacon_source_failed")).toHaveLength(1);
    expect(run.named("watch_beacon_source_answered")).toHaveLength(1);

    first.set(FINALITY, finalityUpdate(352, 500));
    await vi.advanceTimersByTimeAsync(SLOT_MS);
    expect(run.named("watch_beacon_source_recovered")).toEqual([expect.objectContaining({ host: "first.test" })]);
    expect(run.observations.at(-1)).toMatchObject({ finalizedSlot: 352 });
    // The first node answers now, so the answer is no longer from a later node: no further line for it.
    expect(run.named("watch_beacon_source_answered")).toHaveLength(1);

    first.set(FINALITY, {}, 500);
    await vi.advanceTimersByTimeAsync(SLOT_MS);
    expect(run.named("watch_beacon_source_failed")).toHaveLength(2);
    await run.feed.stop();
  });

  it("logs one failed read when every node fails, and one recovery when one answers again", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    first.set(FINALITY, {}, 503);
    second.set(FINALITY, {}, 503);
    const run = startFeed({ first, second, fetchFunction });
    await flush();
    await vi.advanceTimersByTimeAsync(SLOT_MS);
    expect(run.named("watch_beacon_read_failed")).toEqual([expect.objectContaining({ error: expect.objectContaining({ message: "the beacon node answered 503 for the finality update" }) })]);
    second.set(FINALITY, finalityUpdate(320, 500));
    await vi.advanceTimersByTimeAsync(SLOT_MS);
    expect(run.named("watch_beacon_recovered")).toHaveLength(1);
    expect(run.observations).toHaveLength(1);
    await run.feed.stop();
  });

  it("switches to blocks mode when no node serves light clients, without calling any node failed", async () => {
    const { first, second, fetchFunction } = twoBeacons();
    const run = startFeed({ first, second, fetchFunction });
    await flush();
    expect(run.feed.state().mode).toBe("blocks");
    expect(run.named("watch_beacon_source_failed")).toHaveLength(0);
    expect(run.named("watch_mode")).toEqual([expect.objectContaining({ mode: "blocks" })]);
    await run.feed.stop();
  });
});

describe("the light-client updates of several beacon APIs", () => {
  const update = (period: number) => ({ data: { attested_header: { beacon: { slot: String(period * SLOTS_PER_PERIOD) } } } });

  it("asks the next node for a period the first one answers with an empty list, or cannot answer", async () => {
    const empty = await readHistoryFrom(
      handoffSources(fakeGet({ [FIRST]: { status: 200, body: [] }, [SECOND]: { status: 200, body: [update(3)] } }), endpoints()),
      [3],
      SLOTS_PER_PERIOD,
    );
    expect(empty).toEqual({ kind: "serves" });

    const failing = await readHistoryFrom(
      handoffSources(fakeGet({ [FIRST]: new Error("connect ECONNREFUSED"), [SECOND]: { status: 200, body: [update(3)] } }), endpoints()),
      [3],
      SLOTS_PER_PERIOD,
    );
    expect(failing).toEqual({ kind: "serves" });
  });

  it("reports the period missing when no node has it", async () => {
    const missing = await readHistoryFrom(
      handoffSources(fakeGet({ [FIRST]: { status: 200, body: [] }, [SECOND]: { status: 404, body: null } }), endpoints()),
      [3],
      SLOTS_PER_PERIOD,
    );
    expect(missing).toMatchObject({ kind: "missing", period: 3 });
  });
});

/** The endpoints of one chain with the two nodes and no state or archive URLs. */
function endpoints() {
  return { chainId: 1, beaconUrls: [FIRST, SECOND], stateUrls: [], handoffUrls: [], archiveUrls: [] };
}

/** A read that answers by the node's base: a status and body, or an error to throw. */
function fakeGet(answers: Record<string, { status: number; body: unknown } | Error>): JsonGet {
  return async (url) => {
    const base = Object.keys(answers).find((candidate) => url.startsWith(candidate));
    const answer = base === undefined ? undefined : answers[base];
    if (answer === undefined) return { status: 404, body: null };
    if (answer instanceof Error) throw answer;
    return answer;
  };
}
