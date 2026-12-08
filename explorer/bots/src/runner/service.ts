import { join } from "node:path";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { beaconLightClientAbi, messageBridgeAbi, proofCategory, secondsPerSlot, type ProofDirection } from "@zk-bridge/shared";
import { BotConfigError, runnerMinimumPriorityFeeWei, runnerUnpaidSpendCapWei, type RunnerConfig } from "../config/bot-config.ts";
import { createTransactionPort, type TransactionPort } from "../chain/transactions.ts";
import { createIndexerClient } from "../indexer/client.ts";
import { createBoardFeed, type BoardFeed } from "@zk-bridge/shared/msgboard";
import { executeCommand, type CommandExecutor } from "@zk-bridge/shared/prover";
import { createLightClientReader, createProverBinary, createVerifyGuard, describeRoute, type OpeningProver, type ProverBinary } from "@zk-bridge/shared/prover";
import {
  createArchivedProofCacheStore,
  createProofArchiveClient,
  createProofCacheStore,
  createProofPrefetcher,
  createViemPrefetchClient,
  lightClientClock,
  storedHeadBlockHashes,
  storedHeadCacheKey,
} from "@zk-bridge/shared/prover";
import { sidesOfDirection, type BotContext } from "../runtime/context.ts";
import { acquireLock, type HeldLock } from "../runtime/lock-file.ts";
import { runLoop } from "../runtime/loop.ts";
import { createStateFile } from "../runtime/state-file.ts";
import { openSigner, type Signer } from "../signing/open-signer.ts";
import type { DeliveryDependencies, DeliverySettings } from "./delivery.ts";
import { createDepositOpener, type DepositOpener } from "./opener.ts";
import { createQueuedReleaseSweep } from "./queued-release-sweep.ts";
import { gasCapOf } from "./queued-release.ts";
import { createFileOutcomeSink } from "./outcomes.ts";
import { createTokenPricing, pulseChainClientOf } from "./pricing.ts";
import { createRunner, type Runner } from "./runner.ts";
import { createSerialQueue } from "./serial-queue.ts";
import { createSourceReader } from "./source-reader.ts";
import { INITIAL_RUNNER_STATE, runnerStateSchema } from "./state.ts";
import { readRewardAddress } from "./router-reader.ts";

/** Replacements for the parts that touch the outside world. Tests pass fakes. */
export interface RunnerOverrides {
  readonly executor?: CommandExecutor;
  readonly feed?: BoardFeed;
  readonly publicClient?: (rpcUrl: string) => PublicClient;
  readonly signer?: Signer;
  /** Replaces the prover wrapper of a direction. The integration test uses it to stand in for Groth16 verification. */
  readonly prover?: (direction: ProofDirection) => ProverBinary;
  /** Replaces the `opening-proof` command. It gets the direction of the route whose source bridge opens. */
  readonly openingProver?: (direction: ProofDirection) => OpeningProver;
  readonly now?: () => number;
}

/** Input of {@link startRunner}. */
export interface StartRunnerInput {
  readonly context: BotContext;
  readonly signal: AbortSignal;
  /** Check the board and sweep once for each direction, then return. No subscription opens. */
  readonly runOnce: boolean;
  readonly overrides?: RunnerOverrides;
}

function requireRunnerConfig(context: BotContext): RunnerConfig {
  const runner = context.config.runner;
  if (runner === undefined) throw new BotConfigError("The bot configuration has no runner section.");
  return runner;
}

/** Refuses to run when the Multicall3 address holds no code: every batch would revert. */
async function requireMulticall3(input: { readonly client: Pick<PublicClient, "getCode">; readonly address: Address; readonly chainName: string }): Promise<Address> {
  const code = await input.client.getCode({ address: input.address });
  if (code === undefined || code === "0x") {
    throw new BotConfigError(`runner.multicall3 ${input.address} holds no code on ${input.chainName}. Deploy Multicall3 there, or name the address of its deployment.`);
  }
  return input.address;
}

/** The delivery settings that the runner section of the configuration sets, with the wei texts read as numbers. */
export function deliverySettingsOf(runnerConfig: RunnerConfig, destinationChainId: number): DeliverySettings {
  return {
    maximumLossPercent: runnerConfig.maximumLossPercent,
    deliverWithoutOffer: runnerConfig.deliverWithoutOffer,
    deliverUnpaidAfterSeconds: runnerConfig.deliverUnpaidAfterSeconds,
    maximumUnpaidSpendPerDayWei: runnerUnpaidSpendCapWei(runnerConfig, destinationChainId),
    deliveryGasFallback: BigInt(runnerConfig.deliveryGasFallback),
    maximumPrerequisiteRounds: runnerConfig.maximumPrerequisiteRounds,
    prerequisiteGasFallback: BigInt(runnerConfig.prerequisiteGasFallback),
    maximumPrerequisiteSpendPerSweepWei: BigInt(runnerConfig.maximumPrerequisiteSpendPerSweepWei),
    maximumPrerequisiteSpendPerDayWei: BigInt(runnerConfig.maximumPrerequisiteSpendPerDayWei),
    maximumUnrecoveredPrerequisiteLossWei: BigInt(runnerConfig.maximumUnrecoveredPrerequisiteLossWei),
    maximumUnsatisfiedPrerequisiteAttempts: runnerConfig.maximumUnsatisfiedPrerequisiteAttempts,
    maximumBatchSize: runnerConfig.maximumBatchSize,
    maximumBatchGas: BigInt(runnerConfig.maximumBatchGas),
  };
}

/** The direction the other way round. */
function oppositeOf(direction: ProofDirection): ProofDirection {
  return direction === "first-to-second" ? "second-to-first" : "first-to-second";
}

/** The proof cache of the runner: `eth_getProof` answers that the opening proof reads (`proof-prefetch.ts`). */
function proofCacheDirectoryOf(context: BotContext): string {
  return join(context.config.stateDirectory, "proof-cache");
}

function runnerStatePath(context: BotContext, direction: ProofDirection): string {
  return join(context.config.stateDirectory, `runner-${context.pair.name}-${direction}.json`);
}

/**
 * Starts the delivery runner. It first takes a lock file next to the state file of each direction, so that no second
 * runner process writes the same state. It releases the locks when the runner stops, also when it stops with an error.
 *
 * @throws LockHeldError when a live process already runs a runner over one of the state files.
 * @throws BotConfigError when a required setting is missing.
 */
export async function startRunner(input: StartRunnerInput): Promise<void> {
  const locks: HeldLock[] = [];
  try {
    for (const path of new Set((input.context.setup.directions as readonly ProofDirection[]).map((direction) => runnerStatePath(input.context, direction)))) {
      locks.push(await acquireLock({ path: `${path}.lock` }));
    }
    await runRunner(input);
  } finally {
    await Promise.all(locks.map((lock) => lock.release()));
  }
}

/**
 * Runs the delivery runner. For each direction of the setup file it
 *
 * 1. subscribes to the msgboard category of the direction, and reads the board again on each pass for the messages
 *    that a dropped socket missed;
 * 2. checks each proof message and posts `update` when the light client is behind;
 * 3. sweeps the covered, undelivered items of the indexer and delivers those whose fee pays.
 */
async function runRunner(input: StartRunnerInput): Promise<void> {
  const { context, signal } = input;
  const runnerConfig = requireRunnerConfig(context);
  const { setup, pair, vault, logger } = context;
  const overrides = input.overrides ?? {};
  if (setup.msgboardUrl === null) throw new BotConfigError("The setup file has no msgboard endpoint (msgboardUrl).");
  const boardUrl = await vault.resolve(setup.msgboardUrl);
  const signer = overrides.signer ?? (await openSigner({ settings: runnerConfig.signer, vault, logger }));
  logger.info("runner_signer_ready", { address: signer.address, kind: signer.kind });
  const makeClient = overrides.publicClient ?? ((rpcUrl: string) => createPublicClient({ transport: http(rpcUrl, { timeout: 30_000 }) }));
  const indexer = createIndexerClient({ baseUrl: runnerConfig.indexerUrl });
  const executor = overrides.executor ?? executeCommand;
  const feed =
    overrides.feed ??
    createBoardFeed({ boardUrl, reconnectDelayMilliseconds: 1_000, logger: logger.child({ bot: "runner" }) });
  const now = overrides.now ?? Date.now;
  const outcomes = createFileOutcomeSink({
    path: join(context.config.stateDirectory, `outcomes-${pair.name}.jsonl`),
    now: () => new Date(now()),
    knownSecrets: vault.knownSecrets,
  });
  if (runnerConfig.tokenValuationsWei !== undefined) {
    logger.warn("config_deprecated", {
      key: "runner.tokenValuationsWei",
      detail: "ignored: the runner prices tips from PulseX pools on PulseChain, as the dapp and the backend do; a token with no price pays at a tip of at least 1% of the amount. Remove the key",
    });
  }
  const ports = new Map<number, { readonly chain: TransactionPort; readonly client: PublicClient }>();
  const portOf = (rpcUrl: string, chainId: number) => {
    const known = ports.get(chainId);
    if (known !== undefined) return known;
    const client = makeClient(rpcUrl);
    const created = {
      client,
      chain: createTransactionPort({
        client,
        signer,
        chainId,
        priorityFeeWei: runnerConfig.priorityFeeWei === undefined ? undefined : BigInt(runnerConfig.priorityFeeWei),
        minimumPriorityFeeWei: runnerMinimumPriorityFeeWei(runnerConfig, chainId),
        receiptTimeoutMilliseconds: runnerConfig.receiptTimeoutSeconds * 1000,
      }),
    };
    ports.set(chainId, created);
    return created;
  };
  // One guard for the local proof checks of every runner of this process: the forged proofs of the board share one budget (B-4).
  const verifyGuard = createVerifyGuard({ now, logger: logger.child({ bot: "runner" }) });
  const queues = new Map<number, ReturnType<typeof createSerialQueue>>();
  const queueOf = (chainId: number) => {
    const known = queues.get(chainId) ?? createSerialQueue();
    queues.set(chainId, known);
    return known;
  };

  const jobs: Promise<void>[] = [];
  const subscriptions: Array<{ close(): Promise<void> }> = [];
  const openers: DepositOpener[] = [];
  for (const direction of setup.directions as readonly ProofDirection[]) {
    const { source, destination } = sidesOfDirection(pair, direction);
    const directionLogger = logger.child({ bot: "runner", pair: pair.name, direction });
    const destinationPort = portOf(destination.rpcUrl, destination.chainId);
    const sourceClient = portOf(source.rpcUrl, source.chainId).client;
    const binary = createProverBinary({
      binaryPath: runnerConfig.prover.binary,
      pair,
      executor,
      timeoutMilliseconds: runnerConfig.prover.timeoutSeconds * 1000,
      backend: null,
      proverSecret: null,
      baseEnvironment: { PATH: context.environment.PATH ?? "/usr/bin:/bin" },
      temporaryDirectory: join(context.config.stateDirectory, "tmp"),
      stateCacheDirectory: join(context.config.stateDirectory, "beacon-states"),
      proofCacheDirectory: proofCacheDirectoryOf(context),
      // The fork proof of a source state that no node serves any more: the indexer's proof archive, checked by the prover.
      forkProofArchiveUrls: [`${runnerConfig.indexerUrl.replace(/\/+$/, "")}/api/proofs/fork-proofs`],
      logger: directionLogger,
    });
    const prover = overrides.prover?.(direction) ?? binary;
    const deliveryRouter = (runnerConfig.deliveryRouter ?? destination.contracts.deliveryRouter) as Address | null;
    // A runner that only delivers directly uses no router, and reads no reward address.
    const rewardAddress = deliveryRouter === null ? null : await readRewardAddress({ client: destinationPort.client, deliveryRouter, chainName: destination.name });
    const multicall = deliveryRouter === null ? null : await requireMulticall3({ client: destinationPort.client, address: runnerConfig.multicall3 as Address, chainName: destination.name });
    const delivery: DeliveryDependencies = {
      direction,
      sourceChainId: source.chainId,
      chain: destinationPort.chain,
      prover,
      indexer,
      source: createSourceReader(sourceClient, source.contracts.bridge),
      deliveryRouter,
      multicall,
      rewardAddress,
      wrappedNative: destination.contracts.wrappedNative,
      bridge: destination.contracts.bridge,
      tokenFactory: destination.contracts.tokenFactory as Address,
      settings: deliverySettingsOf(runnerConfig, destination.chainId),
      // The prices are PulseX's: read on PulseChain when the pair has it. A testnet pair has no market and reads none.
      pricing: createTokenPricing({ destinationChainId: destination.chainId, wrappedNative: destination.contracts.wrappedNative, pulsechain: pulseChainClientOf(pair.sides, (side) => portOf(side.rpcUrl, side.chainId).client), now }),
      logger: directionLogger,
    };
    const state = createStateFile({
      path: runnerStatePath(context, direction),
      schema: runnerStateSchema,
      initial: INITIAL_RUNNER_STATE,
    });
    const lightClient = createLightClientReader(destinationPort.client, destination.contracts.lightClient);
    // The updates of this direction land on the destination chain, so they can open the bridge there: for the prover it is
    // the source bridge of the opposite route (see `DepositOpenerDependencies`).
    const openingDirection = oppositeOf(direction);
    // The proof cache of the opening proof, archive first: the indexer's proof archive, then the local cache, then (in
    // the prefetcher and the prover) a node. An archived entry is used only when it proves what was asked: the account of
    // the source light client in the requested block (its header read by hash from the source chain), and the key of the
    // head that light client held there (read at that block when the node still can; else the key of the entry's slot).
    const proofCache = createArchivedProofCacheStore({
      archive: createProofArchiveClient({ baseUrl: runnerConfig.indexerUrl }),
      local: createProofCacheStore(proofCacheDirectoryOf(context)),
      readHeader: async (blockHash) => {
        const block = await sourceClient.getBlock({ blockHash });
        return { number: block.number as bigint, stateRoot: block.stateRoot };
      },
      storedSlot: async (key) => {
        try {
          return BigInt(await sourceClient.readContract({ address: key.address as Address, abi: beaconLightClientAbi, functionName: "head", blockNumber: key.blockNumber }));
        } catch {
          return null;
        }
      },
      logger: directionLogger,
    });
    const openingCacheKey = storedHeadCacheKey(destinationPort.client, destination.contracts.lightClient, { chainId: source.chainId, lightClient: source.contracts.lightClient });
    const opener: DepositOpener = createDepositOpener({
      enabled: runnerConfig.openDeposits,
      route: describeRoute(pair, openingDirection).name,
      openingDirection,
      bridge: destination.contracts.bridge,
      readDepositsOpen: async () => (await destinationPort.client.readContract({ address: destination.contracts.bridge, abi: messageBridgeAbi, functionName: "depositsOpen" })) as boolean,
      lightClient,
      prover: overrides.openingProver?.(openingDirection) ?? binary,
      prepareOpening: async () => {
        const key = await openingCacheKey();
        if (key !== null) await proofCache.has(key);
      },
      chain: destinationPort.chain,
      queue: queueOf(destination.chainId),
      state,
      now,
      logger: directionLogger,
    });
    openers.push(opener);
    // The queued releases of the forgery bound on the destination mediator: the runner pays them, so no user has to.
    const queuedReleasePayer = createQueuedReleaseSweep({
      enabled: runnerConfig.queuedReleases.enabled,
      chainId: destination.chainId,
      mediator: destination.contracts.mediator,
      client: destinationPort.client,
      chain: destinationPort.chain,
      indexer,
      state,
      queue: queueOf(destination.chainId),
      now,
      maximumEntriesPerCall: runnerConfig.queuedReleases.maximumEntriesPerCall,
      maximumGasPerCall: gasCapOf(runnerConfig.queuedReleases.maximumGasPerCall, destination.chainId),
      unpaidSpendCapWei: runnerUnpaidSpendCapWei(runnerConfig, destination.chainId),
      logger: directionLogger,
    });
    if (runnerConfig.openDeposits) {
      // The opening proof of this bridge needs `eth_getProof` on the source chain at the block of a stored head, which a
      // node serves only for a short while. Fetch it at each epoch boundary while it is new, until the bridge is open.
      const prefetcher = createProofPrefetcher({
        chainId: source.chainId,
        address: source.contracts.lightClient,
        client: createViemPrefetchClient(sourceClient),
        store: proofCache,
        // The light client on the destination chain tracks the beacon chain of the source: its stored heads are on its grid.
        clock: lightClientClock(destinationPort.client, destination.contracts.lightClient),
        isOpen: async () => (await state.load()).depositsOpen,
        protectedBlockHashes: storedHeadBlockHashes(destinationPort.client, destination.contracts.lightClient),
        logger: directionLogger,
      });
      jobs.push(
        runLoop({
          name: `proof prefetch ${direction}`,
          intervalMilliseconds: secondsPerSlot(source.chainId) * 1000,
          step: () => prefetcher.step(),
          signal,
          runOnce: input.runOnce,
          logger: directionLogger,
        }),
      );
    }
    const runner: Runner = createRunner({
      pairName: pair.name,
      direction,
      sourceChainId: source.chainId,
      destinationChainId: destination.chainId,
      lightClientAddress: destination.contracts.lightClient,
      lightClient,
      delivery,
      state,
      outcomes,
      queue: queueOf(destination.chainId),
      now,
      maximumDeliveriesPerSweep: runnerConfig.maximumDeliveriesPerSweep,
      prerequisiteLossRefusalMilliseconds: runnerConfig.prerequisiteLossRefusalSeconds * 1000,
      logger: directionLogger,
      acceptOracleProof: runnerConfig.acceptOracleProof,
      verifyGuard,
      // A posted update stored a new block: the bridge may open with it, and the proof needs that block while it is recent.
      onUpdatePosted: opener.check,
    });
    const category = proofCategory(pair.name, direction);
    // `handleProofPayload` sweeps after it accepts a proof: the update goes with the first batch, or alone when none follows.
    const onPayload = async (payload: `0x${string}`): Promise<void> => {
      await runner.handleProofPayload(payload);
    };
    if (!input.runOnce) {
      subscriptions.push(
        await feed.subscribe(category, (message) => {
          onPayload(message.data).catch((error: unknown) => directionLogger.error("proof_message_failed", { error }));
        }),
      );
    }
    directionLogger.info("runner_started", { category, pollSeconds: runnerConfig.pollSeconds, deliveryRouter, rewardAddress, openDeposits: runnerConfig.openDeposits });
    jobs.push(
      runLoop({
        name: `runner ${direction}`,
        intervalMilliseconds: runnerConfig.pollSeconds * 1000,
        step: async () => {
          for (const message of await feed.recent(category)) await onPayload(message.data);
          const summary = await runner.sweep();
          directionLogger.debug("runner_sweep", { ...summary });
          // After the deliveries: the queued releases pay from the window's allowance, and need no tip.
          directionLogger.debug("queued_release_pass", { ...(await queuedReleasePayer.sweep()) });
          // At start, and whenever the head moved: by an update of this runner, or of anyone else.
          await opener.check();
        },
        signal,
        runOnce: input.runOnce,
        logger: directionLogger,
      }),
    );
  }
  await Promise.all(jobs);
  for (const opener of openers) opener.stop();
  await Promise.all(subscriptions.map((subscription) => subscription.close()));
  await feed.close();
  await signer.dispose();
}
