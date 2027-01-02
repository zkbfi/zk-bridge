/**
 * Prove on finality. The requests module starts this next to its request service: per watched direction one finality
 * feed of the source beacon node and one watcher that starts the job through the same service, so the same gates,
 * caps and one-job rule apply as to a request from outside.
 */
import { createPublicClient, http, type Hex } from "viem";
import { z } from "zod";
import { BACKEND_START_DELIVERY_GAS, PROOF_DIRECTIONS, beaconUrlsOf, epochSeconds, messageBridgeAbi, secondsPerSlot, type ContractCaller, type Pair, type PairSide, type ProofDirection } from "@zk-bridge/shared";
import { BackendConfigError, type BackendConfig } from "../config.ts";
import { DEFAULT_POLICY, type LightClientFacts } from "../keepalive/plan.ts";
import { fetchJsonGet, handoffSources, readHistoryFrom, readLightClient, type JsonGet } from "../keepalive/sources.ts";
import { handoffEndpointsOf } from "../archive/handoffs.ts";
import type { BackendModuleContext } from "../module.ts";
import { readHeldProofs } from "../requests/held-proofs.ts";
import { findActiveJob, lastProofStartedAt, latestFinishedJobFailed } from "../requests/jobs.ts";
import type { RequestService } from "../requests/service.ts";
import type { GpuGuardTierState } from "../gpu-guard.ts";
import { batchRuleFor, companionProofsFor, deprecatedBatchKeys } from "./batch.ts";
import { MIN_PARTICIPANTS } from "./decide.ts";
import { createDeliveryGasReader } from "./delivery-gas.ts";
import { createEconomicsReader, type DestinationToken } from "./economics.ts";
import { createFinalityFeed } from "./feed.ts";
import { createDepositsReader } from "./deposits.ts";
import { decisionBoardOf } from "./decisions.ts";
import { createDirectionWatcher, type DirectionWatcher, type ListedMessage } from "./watcher.ts";
import { resolveWarmup } from "./warmup.ts";
import { createWarmupStore } from "./warmup-store.ts";

/** How long one beacon or indexer read of the watcher may take, in milliseconds. Short: the watcher races the clock. */
export const WATCH_READ_TIMEOUT_MILLISECONDS = 10_000;

/** The event stream fails when the node sends no headers within this many milliseconds (some proxies hold them). */
export const SSE_OPEN_TIMEOUT_MILLISECONDS = 10_000;

/** The first and the longest wait before the event stream is tried again. */
export const SSE_RETRY_MILLISECONDS = { initial: 5_000, max: 300_000 } as const;

/** How many sent messages of a direction the watcher reads from the indexer. */
export const MESSAGE_LIMIT = 100;

/** A refusal of the request service with a longer wait than this is left to the next finality. */
export const MAX_RETRY_SECONDS = 600;

/** The two sides of a direction: the source chain and the chain of the light client. */
function sidesOf(pair: Pair, direction: ProofDirection): { source: PairSide; destination: PairSide } {
  const [first, second] = pair.sides;
  return direction === "first-to-second" ? { source: first, destination: second } : { source: second, destination: first };
}

/**
 * The directions to watch, or an empty list when the watch is off. Default: on when the indexer and the beacon
 * endpoint of every watched source chain are configured.
 *
 * @throws BackendConfigError when `watch.enabled` is true and the indexer or a beacon endpoint is missing.
 */
export function watchedDirections(config: BackendConfig, pair: Pair): readonly ProofDirection[] {
  const directions = config.watch.directions ?? PROOF_DIRECTIONS;
  if (config.watch.enabled === false) return [];
  const missing = [
    ...(config.indexerUrl === undefined ? ["indexerUrl"] : []),
    ...directions.filter((direction) => sidesOf(pair, direction).source.beaconUrl === null).map((direction) => `beaconUrls.${sidesOf(pair, direction).source.chainId}`),
  ];
  if (missing.length === 0) return directions;
  if (config.watch.enabled === true) throw new BackendConfigError(`watch.enabled needs ${missing.join(" and ")}`);
  return [];
}

/** The other direction of the pair. */
const otherDirection = (direction: ProofDirection): ProofDirection => PROOF_DIRECTIONS.find((other) => other !== direction) as ProofDirection;

/** Whether the GPU spend guard has set every tier to 0 workers (tripped or held). False when it watches no tier. */
export function everyTierZeroed(states: readonly GpuGuardTierState[]): boolean {
  return states.length > 0 && states.every((tier) => tier.state !== "ok");
}

const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const tokenSchema = z
  .object({ address: addressSchema, decimals: z.number().int().nullable(), isBridgedCopy: z.boolean().nullable(), homeChainId: z.number().int().nullable(), homeToken: addressSchema.nullable() })
  .passthrough()
  .nullable();

const feedSchema = z.object({
  items: z.array(
    z.object({
      messageId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      sent: z.object({ timestamp: z.number().int() }).passthrough().nullable(),
      transfer: z.object({ destinationToken: tokenSchema.optional() }).passthrough().nullable().optional(),
    }).passthrough(),
  ),
});

const messageSchema = z.object({ data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/) }).passthrough();

/** Reads the call data of one message from the indexer. */
function messageDataReader(input: { indexerUrl: string; get: JsonGet }): (messageId: Hex) => Promise<Hex> {
  const base = input.indexerUrl.replace(/\/+$/, "");
  return async (messageId) => {
    const answer = await input.get(`${base}/api/messages/${messageId}`);
    if (answer.status !== 200) throw new Error(`the chain indexer answered ${answer.status} for a message`);
    const parsed = messageSchema.safeParse(answer.body);
    if (!parsed.success) throw new Error("the chain indexer sent a message in an unknown shape");
    return parsed.data.data as Hex;
  };
}

/** Reads the sent and waiting messages of a direction from the indexer. */
function messageReader(input: { indexerUrl: string; source: PairSide; destination: PairSide; get: JsonGet }): () => Promise<readonly ListedMessage[]> {
  const base = input.indexerUrl.replace(/\/+$/, "");
  const query = new URLSearchParams({ direction: `${input.source.chainId}>${input.destination.chainId}`, status: "sent,waiting_for_finality", limit: String(MESSAGE_LIMIT) });
  return async () => {
    const answer = await input.get(`${base}/api/feed?${query}`);
    if (answer.status !== 200) throw new Error(`the chain indexer answered ${answer.status} for the feed`);
    const parsed = feedSchema.safeParse(answer.body);
    if (!parsed.success) throw new Error("the chain indexer sent the feed in an unknown shape");
    return parsed.data.items.flatMap((item) =>
      item.sent === null ? [] : [{ messageId: item.messageId as Hex, timestamp: item.sent.timestamp, destinationToken: (item.transfer?.destinationToken ?? null) as DestinationToken | null }],
    );
  };
}

/** What a test replaces. */
export type WatchDependencies = {
  /** The fetch of the beacon reads, the event stream and the indexer. Default: the global one, read at call time. */
  readonly fetchFunction?: () => typeof fetch;
  /** Reads the light client on the destination side. Default: viem over the side's RPC endpoint. */
  readonly readLightClient?: (side: PairSide) => Promise<LightClientFacts>;
  /** Reads `depositsOpen()` of the bridge on a side. Default: viem over the side's RPC endpoint (`chainClient`). */
  readonly readDepositsOpen?: (side: PairSide) => Promise<boolean>;
  /** The execution client of a side, for the prices and the base fee of a batch. Default: viem over the side's RPC endpoint. */
  readonly chainClient?: (side: PairSide) => ChainClient;
};

/** What a batch reads from a chain: views at a block, the newest block number, and the newest block's base fee. */
export type ChainClient = ContractCaller & { readonly getBlockNumber: () => Promise<bigint>; readonly getBlock: () => Promise<{ readonly baseFeePerGas: bigint | null }> };

/**
 * Starts a feed and a watcher per watched direction. Resolves with the function that stops them all.
 *
 * @throws BackendConfigError as {@link watchedDirections}.
 */
export async function startWatch(input: { context: BackendModuleContext; service: RequestService; dependencies?: WatchDependencies }): Promise<() => Promise<void>> {
  const { context, service } = input;
  const { config, pair, logger } = context;
  const directions = watchedDirections(config, pair);
  if (directions.length === 0) {
    logger.info("watch_off", { reason: config.watch.enabled === false ? "watch.enabled is false" : "indexerUrl or a beacon endpoint is not set" });
    return async () => {};
  }
  const fetchFunction = input.dependencies?.fetchFunction ?? (() => globalThis.fetch);
  const get: JsonGet = (url) => fetchJsonGet(fetchFunction(), WATCH_READ_TIMEOUT_MILLISECONDS)(url);
  const readFacts = input.dependencies?.readLightClient ?? ((side: PairSide) => readLightClient(createPublicClient({ transport: http(side.rpcUrl) }), side.contracts.lightClient));
  const ping = config.watch.warmup.enabled ? (context.pingProver ?? null) : null;
  const { leadSeconds: ignoredLead, syncIdleTimeout: _ignoredSync, ...warmup } = config.watch.warmup;
  if (ignoredLead !== undefined) logger.warn("config_ignored", { key: "watch.warmup.leadSeconds", detail: "the lead time is learned now; set defaultLeadSeconds, minLeadSeconds and maxLeadSeconds instead" });
  for (const key of deprecatedBatchKeys(config.watch)) {
    logger.warn("config_deprecated", { key, detail: `read as ${key.replace(/maxWaitSeconds$/, "minIntervalSeconds")}, the minimum time from the direction's last proof; rename it` });
  }
  const chainClient = input.dependencies?.chainClient ?? ((side: PairSide) => createPublicClient({ transport: http(side.rpcUrl) }) as unknown as ChainClient);
  const readDepositsOpen =
    input.dependencies?.readDepositsOpen ?? (async (side: PairSide) => (await chainClient(side).readContract({ address: side.contracts.bridge, abi: messageBridgeAbi, functionName: "depositsOpen" })) === true);
  // The prices are PulseX's: read on PulseChain when the pair has it. A testnet pair needs none.
  const pulseSide = pair.sides.find((side) => side.chainId === 369);
  const pulsechain = pulseSide === undefined ? null : chainClient(pulseSide);
  const warmupStore = createWarmupStore(context.storage);
  // A session open from before this start ran in a process that is gone: end it so the daily cap stops counting it.
  const closed = warmupStore.closeOpenSessions(context.now());
  if (closed > 0) logger.info("warmup_sessions_closed", { count: closed });
  const stoppers: Array<() => Promise<void>> = [];
  // When one direction starts a proof, the other may prove as its companion in the same worker session
  // (archive/dev-history-2026-12-07:docs/superpowers/specs/2026-11-19-one-gpu-session-both-directions-design.md).
  const watchers = new Map<ProofDirection, DirectionWatcher>();
  for (const direction of directions) {
    const { source, destination } = sidesOf(pair, direction);
    const batchRule = batchRuleFor(config.watch, config.pair, direction, epochSeconds(source.chainId));
    const destinationClient = chainClient(destination);
    // The deposit rule of this direction S to D reads the bridge on D (its opening needs an update of the light client
    // on D, which this direction feeds) and the light client on S (it must hold a head first): see `DepositsFacts`.
    const readDeposits = createDepositsReader({
      readOpen: () => readDepositsOpen(destination),
      readRemoteHeadSlot: async () => (await readFacts(source)).headSlot,
      now: context.now,
    });
    const watcher = createDirectionWatcher({
      pairName: config.pair,
      direction,
      sourceChainId: source.chainId,
      readFacts: () => readFacts(destination),
      readMessages: messageReader({ indexerUrl: config.indexerUrl as string, source, destination, get }),
      readHistory: (periods, slotsPerPeriod) => readHistoryFrom(handoffSources(get, handoffEndpointsOf(context, source)), periods, slotsPerPeriod),
      findActiveJob: () => findActiveJob(context.storage, direction),
      readHeldProofs: () => readHeldProofs(context.storage, direction),
      readLastProofAt: () => lastProofStartedAt(context.storage, direction),
      readAdmitAfterSeconds: () => service.admitAfterSeconds(direction),
      readDeposits,
      pendingStaleSeconds: config.limits.pendingProofStaleSeconds,
      batchRule,
      readEconomics: createEconomicsReader({
        destinationChainId: destination.chainId,
        deliveryRouter: destination.contracts.deliveryRouter,
        wrappedNative: destination.contracts.wrappedNative,
        marginWad: batchRule.marginWad,
        now: context.now,
        dependencies: {
          readMessageData: messageDataReader({ indexerUrl: config.indexerUrl as string, get }),
          pulsechain,
          destinationBaseFee: async () => (await destinationClient.getBlock()).baseFeePerGas ?? 0n,
          deliveryGas: createDeliveryGasReader({ indexerUrl: config.indexerUrl as string, chainId: destination.chainId, get, logger, start: BACKEND_START_DELIVERY_GAS }),
        },
      }),
      submit: (request) => service.submit(request),
      ping,
      policy: { ...DEFAULT_POLICY, keepAliveSeconds: config.limits.keepAliveSeconds },
      minParticipants: MIN_PARTICIPANTS,
      warmup,
      observedIdleSeconds: () => context.endpointIdleTimeoutSeconds?.() ?? null,
      warmupStore,
      maxRetrySeconds: MAX_RETRY_SECONDS,
      logger,
      now: context.now,
      onDecision: (decision) => decisionBoardOf(context).record(direction, decision),
      companionProofs: companionProofsFor(config.watch, config.pair, direction),
      gpuTiersZeroed: () => everyTierZeroed(context.gpuGuardState?.() ?? []),
      onProofStarted: () => {
        // A direction whose last job failed is likely broken: its new job ends in seconds and warms no worker, so a
        // companion would pay for its own worker on every retry (2026-12-23..29: 23 to 43 extra proofs a day).
        if (latestFinishedJobFailed(context.storage, direction)) {
          logger.info("proof_companion_skipped", { direction: otherDirection(direction), triggeredBy: direction, reason: "trigger-failing", detail: "the last finished job of the triggering direction failed" });
          return;
        }
        watchers.get(otherDirection(direction))?.companion(direction);
      },
    });
    watchers.set(direction, watcher);
    const slotMilliseconds = secondsPerSlot(source.chainId) * 1000;
    const feed = createFinalityFeed({
      chainId: source.chainId,
      beaconUrls: beaconUrlsOf(source),
      minParticipants: MIN_PARTICIPANTS,
      sse: config.watch.sse,
      pollMilliseconds: (config.watch.pollSeconds ?? secondsPerSlot(source.chainId)) * 1000,
      sseOpenTimeoutMilliseconds: SSE_OPEN_TIMEOUT_MILLISECONDS,
      // A node sends a head event every slot: three silent slots mean the stream is gone.
      sseIdleMilliseconds: 3 * slotMilliseconds + 5_000,
      sseRetryMilliseconds: SSE_RETRY_MILLISECONDS,
      get,
      fetchFunction,
      logger,
      now: context.now,
      onObservation: (observation) => watcher.observe(observation),
    });
    feed.start();
    const scanTimer = setInterval(() => void watcher.scan(), config.watch.scanSeconds * 1000);
    scanTimer.unref();
    stoppers.push(async () => {
      clearInterval(scanTimer);
      await feed.stop();
      await watcher.stop();
    });
  }
  const batches = Object.fromEntries(directions.map((direction) => [direction, batchRuleFor(config.watch, config.pair, direction, epochSeconds(sidesOf(pair, direction).source.chainId))]));
  logger.info("watch_started", {
    directions,
    sse: config.watch.sse,
    warmup: ping !== null,
    lead: warmupStore.lead(resolveWarmup(warmup, context.endpointIdleTimeoutSeconds?.() ?? null)),
    batch: Object.fromEntries(Object.entries(batches).map(([direction, rule]) => [direction, { minIntervalSeconds: rule.minIntervalSeconds, lookaheadSeconds: rule.lookaheadSeconds, profitMargin: Number(rule.marginWad) / 1e18, unpricedAtMaximumPays: rule.unpricedAtMaximumPays }])),
    companionProofs: Object.fromEntries(directions.map((direction) => [direction, companionProofsFor(config.watch, config.pair, direction)])),
  });
  return async () => {
    await Promise.all(stoppers.map((stop) => stop()));
  };
}
