/**
 * The finality feed of one source beacon node: it learns of each new finalized header within seconds and reports it
 * with the participation of the signatures over it.
 *
 * Transport: the event stream `/eth/v1/events` when the node serves it, else a poll every slot. A stream that fails to
 * open, closes or goes silent switches to the poll at once and is tried again with a growing wait. A node that answers
 * 404, 405 or 501 does not serve the stream at all (a provider without `/eth/v1/events`): the feed says so once at info
 * level and tries again only every `UNSUPPORTED_STREAM_RETRY_MILLISECONDS` (an hour), in case the node starts to serve it.
 *
 * Mode, chosen by asking `/eth/v1/beacon/light_client/finality_update` once:
 *
 * - `light-client`: the node serves light-client updates. The reading is that update: the same one the prover takes,
 *   so the finalized header and the signatures are exactly what the proof will carry.
 * - `blocks`: the node answers 404 or 501 (the PulseChain nodes). The prover then builds the update from the newest
 *   block that has a child, signed by the child's sync aggregate. So a new finalized slot is reported once a block
 *   after the one that showed it exists, with that block's participation; a block with too few signers is followed by
 *   the next one.
 */
import { hostOf, type JsonGet } from "../keepalive/sources.ts";
import type { Logger } from "../logger.ts";
import { participantsOfBlock, readingFromFinalityUpdate, slotOfHeadEvent, slotOfHeader, type FinalityReading } from "./beacon.ts";
import { readEventStream, EventStreamError, type ServerSentEvent } from "./sse.ts";

/** How the feed learned of a reading. */
export type Transport = "sse" | "poll";

/** How the feed reads finality: from light-client updates, or from blocks. */
export type FeedMode = "light-client" | "blocks";

/** One new reading, with when its trigger arrived (milliseconds since 1970). */
export type FinalityObservation = FinalityReading & { readonly source: Transport; readonly receivedAt: number };

const LIGHT_CLIENT_TOPIC = "light_client_finality_update";

/** A node that answers 404 or 501 for the finality update serves no light client (the PulseChain nodes). */
class NoLightClientError extends Error {}

/** A beacon API that failed one read, with its position in the list. */
type SourceFailure = { readonly position: number; readonly error: unknown };

/** The answers of a node that does not serve the event stream at all, as opposed to one that fails for a while. */
const UNSUPPORTED_STREAM_STATUSES: ReadonlySet<number> = new Set([404, 405, 501]);

/** How long the feed waits before it asks again a node that does not serve the event stream. */
export const UNSUPPORTED_STREAM_RETRY_MILLISECONDS = 3_600_000;

/** Input of {@link createFinalityFeed}. */
export type FinalityFeedInput = {
  readonly chainId: number;
  /**
   * The beacon APIs of the chain in the order they are asked. Each read tries them in turn and takes the first that
   * answers with usable data; the event stream follows the one that answered last.
   */
  readonly beaconUrls: readonly string[];
  /** In blocks mode, a block with fewer signers than this is followed by the next one. */
  readonly minParticipants: number;
  /** Try the event stream. With false the feed only polls. */
  readonly sse: boolean;
  readonly pollMilliseconds: number;
  readonly sseOpenTimeoutMilliseconds: number;
  readonly sseIdleMilliseconds: number;
  readonly sseRetryMilliseconds: { readonly initial: number; readonly max: number };
  readonly get: JsonGet;
  readonly fetchFunction: () => typeof fetch;
  readonly logger: Logger;
  readonly now: () => number;
  readonly onObservation: (observation: FinalityObservation) => void;
};

/** A running feed. */
export interface FinalityFeed {
  start(): void;
  /** Stops the stream and the poll, and waits for the running read. */
  stop(): Promise<void>;
  /** The transport and mode in use, null before they are known. */
  state(): { readonly transport: Transport | null; readonly mode: FeedMode | null };
}

type Trigger = { readonly source: Transport; readonly receivedAt: number; readonly headSlot?: number; readonly update?: unknown };

/** A wait that ends early when `signal` aborts. */
function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

/** Builds the feed. Nothing runs before {@link FinalityFeed.start}. */
export function createFinalityFeed(input: FinalityFeedInput): FinalityFeed {
  const { chainId, logger } = input;
  const bases = input.beaconUrls.map((url) => url.replace(/\/+$/, ""));
  const hosts = input.beaconUrls.map((url) => hostOf(url));
  // The position of the beacon API that answered the last read. Reads start again from the first each time.
  let answeringPosition = 0;
  // The positions of the beacon APIs that failed a read which another one then answered, until they answer again.
  const failingSources = new Set<number>();
  const streamBase = (): string => bases[answeringPosition] as string;
  const stopping = new AbortController();
  let mode: FeedMode | null = null;
  let transport: Transport | null = null;
  let streamTopics: readonly string[] = [];
  let lightClientTopicRefused = false;
  let connection: AbortController | null = null;
  let last: FinalityReading | null = null;
  let pending: { readonly finalizedSlot: number; readonly headAbove: number } | null = null;
  let failing = false;
  let running: Promise<void> | null = null;
  let queued: Trigger | null = null;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let streamLoop: Promise<void> = Promise.resolve();

  const setTransport = (next: Transport): void => {
    if (transport === next) return;
    transport = next;
    logger.info("watch_transport", { chainId, transport: next, mode });
  };

  const setMode = (next: FeedMode): void => {
    if (mode === next) return;
    mode = next;
    logger.info("watch_mode", { chainId, mode: next });
    // The topics of an open stream depend on the mode: subscribe again.
    connection?.abort();
  };

  const emit = (reading: FinalityReading, trigger: Trigger): void => {
    last = reading;
    input.onObservation({ ...reading, source: trigger.source, receivedAt: trigger.receivedAt });
  };

  async function readSlot(id: "finalized" | "head", base: string): Promise<number> {
    const answer = await input.get(`${base}/eth/v1/beacon/headers/${id}`);
    const slot = answer.status === 200 ? slotOfHeader(answer.body) : null;
    if (slot === null) throw new Error(`the beacon node answered ${answer.status} for the ${id} header`);
    return slot;
  }

  async function checkBlocks(trigger: Trigger, base: string): Promise<void> {
    const finalized = await readSlot("finalized", base);
    const head = trigger.headSlot ?? (await readSlot("head", base));
    if ((last === null || finalized > last.finalizedSlot) && (pending === null || finalized > pending.finalizedSlot)) pending = { finalizedSlot: finalized, headAbove: head };
    if (pending === null || head <= pending.headAbove) return;
    const block = await input.get(`${base}/eth/v2/beacon/blocks/${head}`);
    if (block.status !== 200) throw new Error(`the beacon node answered ${block.status} for block ${head}`);
    const participants = participantsOfBlock(block.body);
    const reading = { finalizedSlot: pending.finalizedSlot, signatureSlot: head, participants };
    pending = participants !== null && participants >= input.minParticipants ? null : { ...pending, headAbove: head };
    emit(reading, trigger);
  }

  /** One read against one beacon API. A 404 or 501 for the finality update throws {@link NoLightClientError}. */
  async function check(trigger: Trigger, base: string): Promise<void> {
    if (mode !== "blocks") {
      let body = trigger.update;
      if (body === undefined) {
        const answer = await input.get(`${base}/eth/v1/beacon/light_client/finality_update`);
        if (answer.status === 404 || answer.status === 501) throw new NoLightClientError(`the beacon node answered ${answer.status} for the finality update`);
        if (answer.status !== 200) throw new Error(`the beacon node answered ${answer.status} for the finality update`);
        setMode("light-client");
        body = answer.body;
      }
      const reading = readingFromFinalityUpdate(body);
      if (reading === null) throw new Error("the beacon node sent a finality update in an unknown shape");
      const better =
        last === null || reading.finalizedSlot > last.finalizedSlot || (reading.finalizedSlot === last.finalizedSlot && (reading.participants ?? -1) > (last.participants ?? -1));
      if (better) emit(reading, trigger);
      return;
    }
    await checkBlocks(trigger, base);
  }

  /** Records which beacon API answered, and logs the failures that the answer made it skip. */
  function answered(position: number, failures: readonly SourceFailure[]): void {
    for (const failure of failures) {
      if (failingSources.has(failure.position)) continue;
      failingSources.add(failure.position);
      logger.warn("watch_beacon_source_failed", { chainId, host: hosts[failure.position], error: failure.error, answeredBy: hosts[position] });
    }
    if (failingSources.delete(position)) logger.info("watch_beacon_source_recovered", { chainId, host: hosts[position] });
    if (position === answeringPosition) return;
    answeringPosition = position;
    if (position > 0) logger.info("watch_beacon_source_answered", { chainId, host: hosts[position], position: position + 1 });
    // The stream subscribes again to the beacon API that answers now.
    connection?.abort();
  }

  /**
   * One read, tried against each beacon API in order until one answers. A failure, a timeout or an answer without
   * usable data moves on to the next. When every beacon API gave a 404 or 501 for the finality update, no node serves
   * light clients: the feed reads blocks from then on.
   */
  async function checkAcrossSources(trigger: Trigger): Promise<void> {
    const failures: SourceFailure[] = [];
    for (const [position, base] of bases.entries()) {
      try {
        await check(trigger, base);
        answered(position, failures);
        return;
      } catch (error) {
        failures.push({ position, error });
      }
    }
    if (mode !== "blocks" && failures.every((failure) => failure.error instanceof NoLightClientError)) {
      setMode("blocks");
      return checkAcrossSources(trigger);
    }
    throw (failures[failures.length - 1] as SourceFailure).error;
  }

  /** Runs one check at a time. A trigger that arrives meanwhile replaces any queued one and runs next. */
  function trigger(next: Trigger): void {
    if (running !== null) {
      queued = next;
      return;
    }
    running = (async () => {
      let current: Trigger | null = next;
      while (current !== null && !stopping.signal.aborted) {
        queued = null;
        try {
          await checkAcrossSources(current);
          if (failing) logger.info("watch_beacon_recovered", { chainId });
          failing = false;
        } catch (error) {
          // One line when reads start failing and one when they recover: a poll every slot must not flood the log.
          if (!failing) logger.warn("watch_beacon_read_failed", { chainId, error });
          failing = true;
        }
        current = queued;
      }
      running = null;
    })();
  }

  function onEvent(event: ServerSentEvent): void {
    const receivedAt = input.now();
    let data: unknown = null;
    try {
      data = JSON.parse(event.data);
    } catch {
      // A broken event triggers a read like any other; the light-client parser refuses the null.
    }
    if (event.event === LIGHT_CLIENT_TOPIC) trigger({ source: "sse", receivedAt, update: data });
    else if (event.event === "finalized_checkpoint") trigger({ source: "sse", receivedAt });
    else if (event.event === "head" && !(mode === "light-client" && streamTopics.includes(LIGHT_CLIENT_TOPIC))) {
      trigger({ source: "sse", receivedAt, ...(slotOfHeadEvent(data) === null ? {} : { headSlot: slotOfHeadEvent(data) as number }) });
    }
  }

  async function runStream(): Promise<void> {
    let delay = input.sseRetryMilliseconds.initial;
    // Whether the node answered that it does not serve the stream, so the line is written once, not on every hourly look.
    let streamUnsupported = false;
    while (!stopping.signal.aborted) {
      const topics = ["head", "finalized_checkpoint", ...(mode === "light-client" && !lightClientTopicRefused ? [LIGHT_CLIENT_TOPIC] : [])];
      connection = new AbortController();
      let failure: unknown;
      try {
        await readEventStream({
          url: `${streamBase()}/eth/v1/events?topics=${topics.join(",")}`,
          fetchFunction: input.fetchFunction(),
          openTimeoutMilliseconds: input.sseOpenTimeoutMilliseconds,
          idleMilliseconds: input.sseIdleMilliseconds,
          signal: AbortSignal.any([stopping.signal, connection.signal]),
          onOpen: () => {
            streamUnsupported = false;
            streamTopics = topics;
            delay = input.sseRetryMilliseconds.initial;
            setTransport("sse");
          },
          onEvent,
        });
        if (stopping.signal.aborted) return;
        // A mode change closed the stream to subscribe again.
        if (connection.signal.aborted) continue;
        failure = new EventStreamError("the beacon node closed the stream", 200);
      } catch (error) {
        failure = error;
      }
      if (failure instanceof EventStreamError && failure.status === 400 && topics.includes(LIGHT_CLIENT_TOPIC)) {
        lightClientTopicRefused = true;
        logger.info("watch_sse_topic_refused", { chainId, topic: LIGHT_CLIENT_TOPIC });
        continue;
      }
      streamTopics = [];
      setTransport("poll");
      trigger({ source: "poll", receivedAt: input.now() });
      if (failure instanceof EventStreamError && failure.status !== null && UNSUPPORTED_STREAM_STATUSES.has(failure.status)) {
        // The node does not serve the stream: the poll is the transport, not a fallback. One line, then an hourly look.
        if (!streamUnsupported) {
          streamUnsupported = true;
          logger.info("watch_sse_unsupported", { chainId, status: failure.status, retryInSeconds: UNSUPPORTED_STREAM_RETRY_MILLISECONDS / 1000 });
        }
        await sleep(UNSUPPORTED_STREAM_RETRY_MILLISECONDS, stopping.signal);
        continue;
      }
      streamUnsupported = false;
      logger.warn("watch_sse_failed", { chainId, error: failure, retryInSeconds: delay / 1000 });
      await sleep(delay, stopping.signal);
      delay = Math.min(delay * 2, input.sseRetryMilliseconds.max);
    }
  }

  return {
    start() {
      pollTimer = setInterval(() => {
        if (transport !== "sse") trigger({ source: "poll", receivedAt: input.now() });
      }, input.pollMilliseconds);
      pollTimer.unref();
      // The first look finds the mode, so the stream subscribes to the right topics.
      trigger({ source: "poll", receivedAt: input.now() });
      if (!input.sse) {
        setTransport("poll");
        return;
      }
      // The first look is running now; the stream starts when it is done.
      streamLoop = (running as unknown as Promise<void>).then(runStream);
    },
    async stop() {
      stopping.abort();
      clearInterval(pollTimer);
      await streamLoop;
      await running;
    },
    state: () => ({ transport, mode }),
  };
}
