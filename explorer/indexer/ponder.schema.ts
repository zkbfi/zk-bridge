import { index, onchainTable, primaryKey } from "ponder";

/**
 * The tables of the explorer indexer. Every address and hash is lowercase hex. Block numbers, timestamps (seconds),
 * slots and amounts are bigint columns. Amounts are integers in base units; rates are scaled by 1e18.
 *
 * `messages` is the spine: one row per bridge message, from its send on the source chain to its delivery on the
 * destination chain. A row can start from either side, because the two chains are indexed without a shared order.
 * Every writer merges its facts into the row and recomputes `status` with `deriveStatus` from `@zk-bridge/shared`.
 */

/** One bridge message. `kind` is `token` when the executor is the remote mediator and the data is a handler call. */
export const messages = onchainTable(
  "messages",
  (t) => ({
    messageId: t.hex().primaryKey(),
    sourceChainId: t.integer().notNull(),
    destinationChainId: t.integer().notNull(),
    /** `<sourceChainId>><destinationChainId>`, for example `1>369`. */
    direction: t.text().notNull(),
    kind: t.text().notNull().default("message"),
    status: t.text().notNull(),
    sender: t.hex(),
    executor: t.hex(),
    dataType: t.integer(),
    data: t.hex(),
    sentTransactionHash: t.hex(),
    sentBlockNumber: t.bigint(),
    sentTimestamp: t.bigint(),
    /** The position of the `UserRequestForAffirmation` log in its block. The evidence of the message needs it. */
    sentLogIndex: t.integer(),
    deliveredTransactionHash: t.hex(),
    deliveredBlockNumber: t.bigint(),
    deliveredTimestamp: t.bigint(),
    /** The account that sent the execution transaction. */
    executedBy: t.hex(),
    /** The slot of the first stored head that covered this message, or null. */
    coveredByHeadSlot: t.bigint(),
    coveredAtTimestamp: t.bigint(),
    callbackFailed: t.boolean().notNull().default(false),
    /** True when the mediator emitted `ReleaseFailed`: the recipient could not take the release. Final. */
    releaseFailed: t.boolean().notNull().default(false),
  }),
  (table) => ({
    statusIndex: index().on(table.status),
    sentTimestampIndex: index().on(table.sentTimestamp),
    senderIndex: index().on(table.sender),
    destinationIndex: index().on(table.destinationChainId, table.coveredByHeadSlot),
  }),
);

/** The token view of a message of kind `token`. Joined to `messages` by `messageId`. */
export const transfers = onchainTable(
  "transfers",
  (t) => ({
    messageId: t.hex().primaryKey(),
    sourceChainId: t.integer().notNull(),
    destinationChainId: t.integer().notNull(),
    /** The token on the source chain. */
    sourceToken: t.hex(),
    /** The token on the destination chain. Known from the message, or from the delivery. */
    destinationToken: t.hex(),
    /** The account that started the transfer on the source chain. */
    sender: t.hex(),
    recipient: t.hex(),
    /** The amount that was locked or burned, Base units of the source token. */
    value: t.bigint(),
    /** The amount that the delivery paid, from `TokensBridged`. Null until a payment. */
    deliveredValue: t.bigint(),
    /** The account that received the tokens. Null until a payment. It is always the recipient. */
    paidTo: t.hex(),
    handler: t.text(),
    deploysCopy: t.boolean().notNull().default(false),
    hasCallback: t.boolean().notNull().default(false),
    /** True when the source token is native on the source chain (lock) and false when it is a bridged copy (burn). */
    sourceIsNative: t.boolean(),
    sentTimestamp: t.bigint(),
    /**
     * The delivery fee, when `paidTo` is a configured delivery router (`deliveryRoutersOf`). Read from the router's
     * `Delivered` event, or for a router without it from the transfer logs of the delivery transaction, or (an unwrap of
     * an older router) completed from the terms at query time. See `router-delivery.ts` in `@zkb/data`.
     */
    deliveryRouter: t.hex(),
    /** What the router received and could deliver. Base units of the destination token. */
    routerAmount: t.bigint(),
    /** The fee to the deliverer, or null when unknown. */
    fee: t.bigint(),
    /** What the recipient received after the fee, or null when unknown. Zero after a hand-off. */
    received: t.bigint(),
    /** The account that received the fee (the router's reward address). */
    deliverer: t.hex(),
    /** The account that the router paid. */
    finalRecipient: t.hex(),
    /** `event`, `logs` or `terms`. */
    feeSource: t.text(),
    /** `PayoutRefused`, `InvalidTerms` or `Reentered` when the router handed the amount off (`DeliveryFailed`); null otherwise. */
    handOffReason: t.text(),
    /** True when the failed delivery address refused the hand-off (`HandOffRefused`): the amount stays in the router for `sweep`. */
    handOffRefused: t.boolean(),
    /** The router's `CallFailed`: the call after the delivery failed with its full gas. */
    callFailedTarget: t.hex(),
    callFailedRecipient: t.hex(),
    callFailedGas: t.bigint(),
  }),
  (table) => ({
    sourceTokenIndex: index().on(table.sourceToken),
    recipientIndex: index().on(table.recipient),
    finalRecipientIndex: index().on(table.finalRecipient),
  }),
);

/** A token seen by the bridge, native or bridged copy. */
export const tokens = onchainTable(
  "tokens",
  (t) => ({
    chainId: t.integer().notNull(),
    address: t.hex().notNull(),
    name: t.text(),
    symbol: t.text(),
    decimals: t.integer().notNull(),
    /** False when the token metadata could not be read from the chain. `decimals` is then 18 by assumption. */
    metadataRead: t.boolean().notNull(),
    isBridgedCopy: t.boolean().notNull(),
    /** The chain where the native token lives. For a native token, its own chain. */
    homeChainId: t.integer().notNull(),
    homeToken: t.hex().notNull(),
    registeredTransactionHash: t.hex(),
    registeredBlockNumber: t.bigint(),
    registeredTimestamp: t.bigint(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.chainId, table.address] }) }),
);

/** Mediator balance of a native token on its home chain. Read from the contract. */
export const escrow = onchainTable(
  "escrow",
  (t) => ({
    chainId: t.integer().notNull(),
    token: t.hex().notNull(),
    /** `mediatorBalance(token)`: the tokens locked for holders of the bridged copy. */
    balance: t.bigint().notNull(),
    updatedBlockNumber: t.bigint().notNull(),
    updatedTimestamp: t.bigint().notNull(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.chainId, table.token] }) }),
);

/** Supply of a bridged copy, summed from its mint and burn transfers. */
export const bridgedSupply = onchainTable(
  "bridged_supply",
  (t) => ({
    chainId: t.integer().notNull(),
    token: t.hex().notNull(),
    nativeToken: t.hex().notNull(),
    homeChainId: t.integer().notNull(),
    minted: t.bigint().notNull(),
    burned: t.bigint().notNull(),
    supply: t.bigint().notNull(),
    updatedBlockNumber: t.bigint().notNull(),
    updatedTimestamp: t.bigint().notNull(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.chainId, table.token] }) }),
);

/**
 * Failed-release and callback-failure events of the token mediator, one row each. `kind` is `release_failed` or
 * `callback_failed`. `account` is the recipient. A failed release is final: the mediator keeps no claim record.
 */
export const releaseEvents = onchainTable(
  "release_events",
  (t) => ({
    id: t.text().primaryKey(),
    chainId: t.integer().notNull(),
    kind: t.text().notNull(),
    token: t.hex().notNull(),
    account: t.hex(),
    value: t.bigint(),
    messageId: t.hex(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
  (table) => ({ messageIndex: index().on(table.messageId) }),
);

/**
 * A release that the forgery bound queued on the destination mediator, one row per message (`ReleaseQueued`). The
 * mediator pays the queue window by window (`QueuedReleasePaid`). `remaining` is what the entry still waited for at the
 * last event: an entry with a call that was partly counted at the moment it queued shows its whole `value` until the
 * first payment event (the live `queuedReleaseAt` has the exact number). `state` is `open`, `paid` (nothing remains) or
 * `failed` (the token refused the payout: `ReleaseFailed`). Old mediators emit none of these events, so the table stays empty.
 */
export const queuedReleases = onchainTable(
  "queued_releases",
  (t) => ({
    messageId: t.hex().primaryKey(),
    chainId: t.integer().notNull(),
    token: t.hex().notNull(),
    recipient: t.hex().notNull(),
    value: t.bigint().notNull(),
    remaining: t.bigint().notNull(),
    queueIndex: t.bigint().notNull(),
    state: t.text().notNull(),
    queuedTransactionHash: t.hex().notNull(),
    queuedBlockNumber: t.bigint().notNull(),
    queuedTimestamp: t.bigint().notNull(),
    updatedTimestamp: t.bigint().notNull(),
    /** When the token refused the payout and the entry was parked (`ReleaseParked`). Null for an entry never parked. */
    parkedTimestamp: t.bigint(),
  }),
  (table) => ({ tokenIndex: index().on(table.chainId, table.token, table.state) }),
);

/** One light client head update. `chainId` is the chain that holds the light client (the destination). */
export const headUpdates = onchainTable(
  "head_updates",
  (t) => ({
    chainId: t.integer().notNull(),
    slot: t.bigint().notNull(),
    headerRoot: t.hex().notNull(),
    executionBlockHash: t.hex().notNull(),
    /** The execution block of the tracked (source) chain that the head holds. Read from the light client. */
    executionBlockNumber: t.bigint().notNull(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    gasUsed: t.bigint().notNull(),
    effectiveGasPrice: t.bigint().notNull(),
    /** `gasUsed * effectiveGasPrice`, in wei of the chain's coin. */
    costWei: t.bigint().notNull(),
    poster: t.hex().notNull(),
  }),
  (table) => ({
    pk: primaryKey({ columns: [table.chainId, table.slot] }),
    timeIndex: index().on(table.chainId, table.timestamp),
  }),
);

/**
 * The stored head of the light client on each chain: the newest update, or, before any update, the checkpoint the
 * light client was deployed with. That checkpoint is read with `head()` at a named block (the first chain tip where
 * the contract answers, or the block before the first update), and has no execution block: the contract keeps none.
 */
export const lightClientHeads = onchainTable("light_client_heads", (t) => ({
  chainId: t.integer().primaryKey(),
  slot: t.bigint().notNull(),
  headerRoot: t.hex().notNull(),
  /** Null while the head is the checkpoint of the deployment. */
  executionBlockNumber: t.bigint(),
  /** When the newest update was stored. Null while no update came. */
  updatedTimestamp: t.bigint(),
  updateCount: t.integer().notNull(),
  /** The head the light client was deployed with, or null when the indexer could not read it. */
  initialSlot: t.bigint(),
  /** The block of this chain at which that first head was read. */
  initialHeadBlockNumber: t.bigint(),
  /** `genesisTime()` and `secondsPerSlot()` of the light client: they give the start time of any slot. */
  genesisTime: t.bigint(),
  secondsPerSlot: t.bigint(),
}));

/** The newest block that the indexer processed on each chain (every few blocks). */
export const chainTips = onchainTable("chain_tips", (t) => ({
  chainId: t.integer().primaryKey(),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
  /** The base fee of that block in wei per gas. Null when the chain has no base fee or the block did not report one. */
  baseFeePerGas: t.bigint(),
}));

/**
 * The gas of one delivery transaction, one row per delivered message. The row holds no kind, because the send and the
 * delivery arrive in either order. The report classifies at query time from `messages` and `transfers`.
 * `gasUsed` is the gas of the whole transaction receipt. A batch transaction has no row, since its gas cannot be split.
 */
export const deliveryCosts = onchainTable(
  "delivery_costs",
  (t) => ({
    messageId: t.hex().primaryKey(),
    destinationChainId: t.integer().notNull(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    gasUsed: t.bigint().notNull(),
    effectiveGasPrice: t.bigint().notNull(),
  }),
  (table) => ({ chainTimeIndex: index().on(table.destinationChainId, table.timestamp) }),
);

/**
 * What one transaction of the bridge cost (a send, a delivery, a light client update): gas × effective gas price in wei,
 * and in dollars at the native coin's PulseX price read at a named PulseChain block (for an Ethereum transaction, the
 * PulseChain block nearest its timestamp). No price on testnets. A reindex from `startBlock` fills it for the past.
 */
export const transactionCosts = onchainTable(
  "transaction_costs",
  (t) => ({
    chainId: t.integer().notNull(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    gasUsed: t.bigint().notNull(),
    effectiveGasPrice: t.bigint().notNull(),
    /** `gasUsed * effectiveGasPrice`, in wei of the chain's coin. */
    costWei: t.bigint().notNull(),
    /** One native coin in USD × 1e18, or null. */
    usdPerNativeE18: t.bigint(),
    /** The PulseChain block the price was read at, or null. */
    priceBlock: t.bigint(),
    /** `pulsex-pls-usd` or `pulsex-weth-copy`, or null. */
    priceSource: t.text(),
    /** The cost in USD scaled by 1e18 (like wei), rounded down, or null. */
    costUsd: t.bigint(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.chainId, table.transactionHash] }) }),
);

/** Gate events. `kind` is `confirmed`, `sealed`, `beacon_roots_detected` or `canary_fired`. */
export const gateEvents = onchainTable(
  "gate_events",
  (t) => ({
    id: t.text().primaryKey(),
    chainId: t.integer().notNull(),
    kind: t.text().notNull(),
    epoch: t.bigint(),
    version: t.hex(),
    slot: t.bigint(),
    canary: t.integer(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
  (table) => ({ chainIndex: index().on(table.chainId, table.timestamp) }),
);

/** The gate state on each chain, folded from its events. */
export const gateStates = onchainTable("gate_states", (t) => ({
  chainId: t.integer().primaryKey(),
  sealed: t.boolean().notNull(),
  sealedVersion: t.hex(),
  sealedSlot: t.bigint(),
  /** True once a beacon roots probe or a canary worked, or a confirmation happened. Null-free: starts false. */
  enforcing: t.boolean().notNull(),
  lastConfirmedEpoch: t.bigint(),
  lastConfirmedVersion: t.hex(),
  lastConfirmedTimestamp: t.bigint(),
  confirmations: t.integer().notNull(),
}));

/** Fork versions that the fork registry observed. */
export const registryObservations = onchainTable(
  "registry_observations",
  (t) => ({
    chainId: t.integer().notNull(),
    version: t.hex().notNull(),
    slot: t.bigint().notNull(),
    transactionHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
  (table) => ({ pk: primaryKey({ columns: [table.chainId, table.version] }) }),
);

/** Bridge state on each chain: whether sends are open. */
export const bridgeStates = onchainTable("bridge_states", (t) => ({
  chainId: t.integer().primaryKey(),
  depositsOpen: t.boolean().notNull(),
  openedRemoteSlot: t.bigint(),
  openedBlockNumber: t.bigint(),
  openedTimestamp: t.bigint(),
}));
