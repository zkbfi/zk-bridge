# Bots: proof publisher, delivery runner and testnet traffic

Three bots in TypeScript. They share `explorer/shared` (ABIs, pair registry, message decoding, setup file, secret store,
redactor) with the indexer and the terminal dashboard. Design: `docs/bots.md`.

- The **publisher** makes light client update proofs on a remote graphics processor and posts them on msgboard. It holds no wallet.
- The **runner** reads those proofs, posts `update` to the destination light client when it is behind, and delivers
  covered transfers and messages for the fee that each transfer offers. It holds a wallet on the destination chain.
- The **traffic** bot (testnets) sends small test transfers back and forth, a random number each hour, so both chains see regular
  traffic and the runner and the prover have work to measure. It holds a wallet on both chains. See "The traffic bot".

## Commands

All commands run in `explorer/`.

```sh
pnpm install
pnpm --filter @zk-bridge/bots run test                # unit tests (no network, no chain)
pnpm --filter @zk-bridge/bots run test:integration    # local chain: needs anvil and forge; compiles the repository once
pnpm --filter @zk-bridge/bots run typecheck

pnpm --filter @zk-bridge/bots run start publisher --config bots.json
pnpm --filter @zk-bridge/bots run start runner --config bots.json
pnpm --filter @zk-bridge/bots run start traffic --config bots.json
# add --once to run one pass and exit
```

The binary name is `zk-bridge-bot` (`bin/zk-bridge-bot.mjs`). It runs the TypeScript source with `tsx`, because the
workspace has no build step. Logs go to standard error as one JSON object per line. Nothing else prints.

The bots call `zk-bridge-prover` (`prover/`). Build it first: `cargo build --release` in `prover/`.
The runner needs the `verify` command, which this change added to the prover.

## Configuration

Two files. The **setup file** is the one that the terminal dashboard writes in its Prover setup view
(`~/.config/zk-bridge-explorer/prover-setup.json`, or `EXPLORER_CONFIG_DIR`). It holds the remote prover endpoint, the
references to the RunPod key and to the RPC and beacon endpoints, the msgboard endpoint, the pair, the directions and the
proving policy. The **bot configuration** adds what only a bot needs. A sample is `bots.example.json`.

| Field | Meaning |
|---|---|
| `setupFile` | The setup file. Default: the dashboard path. |
| `deploymentFile` | The file that `docker/deploy.sh` writes (or the variable `EXPLORER_DEPLOYMENT_FILE`). |
| `stateDirectory` | State files and the outcome log. |
| `secretStore` | `none` (default), `system` (Keychain or Secret Service, else the encrypted file) or `encrypted-file`, with `passwordVariable`. |
| `maximumMessageBytes` | The largest msgboard message. Default 8192. |
| `publisher.prover.binary`, `.timeoutSeconds` | The `zk-bridge-prover` binary. |
| `publisher.apiKeyVariable` | The variable that the prover reads the RunPod key from. Default `RUNPOD_API_KEY`. |
| `publisher.remote` | `{ "mode": "load-balancing" }`. The only mode today. It may add `endpoints`, a list of proving endpoints in priority order (`[{ "label", "url", "apiKeyVariable"?, "readyWaitSeconds"?, "timeoutSeconds"?, "attempts"? }]`, as in the backend, `explorer/backend/README.md`, "Proving endpoints"). With `endpoints` the setup file's `endpointUrl` and `runpodApiKey` are not used: each key comes from the environment variable that its entry names, and every endpoint address is removed from the logs. |
| `publisher.backend` | `remote` (default) or `oracle`. The `oracle` backend is for local testing only. The prover signs with a test key, and only a local chain accepts that signature. Never set it on a live deployment. Only the tests and the end-to-end run set it. With it, the publisher posts the oracle form of the proof message (version 2). |
| `publisher.oracleKeyVariable` | The variable that holds the test key of the `oracle` backend. Default `ORACLE_KEY`. With `oracle`, the setup file needs no remote prover endpoint and no RunPod key. |
| `publisher.pollSeconds`, `.republishSeconds`, `.retryBackoffSeconds` | 30, 600 and 120. |
| `publisher.indexerUrl` | Required when the policy proves when a transfer waits. |
| `runner.signer` | `private-key`, `keystore`, `mnemonic`, `ledger` or `trezor`, as in the dashboard. |
| `runner.indexerUrl` | The indexer. |
| `runner.maximumLossPercent` | A whole number from 0 to 100. A delivery is a loss only when its fee is below its cost. A delivery at break-even (fee equal to cost, including a zero cost with a zero fee) always delivers, even at a limit of 0. Below the cost, the runner leaves out a delivery whose loss is this share of its cost or more. The cost includes the share of the light client update that the delivery carries. A left-out message stays deliverable by anyone. Default 20. It judges a tip in a token that has a price; a tip in a token with no price is judged by the automatic maximum instead (see "Prices and the tip verdict"). A configuration that still names `minimumMarginWei` is refused. |
| `runner.acceptOracleProof` | Take proofs in the oracle form (message version 2, a 65 byte proof). For local testing only: set it only when the destination light client uses the oracle stand-in as its verifier. Never on a live deployment. Default off. |
| `runner.deliverWithoutOffer` | Deliver items with no fee offer, for the gas cost alone. Default off. |
| `runner.deliverUnpaidAfterSeconds` | A whole number of seconds, or `null` to turn the rule off. Default 3600. A covered item that has waited this long since a stored head covered it (the `covered.timestamp` of the indexer feed) is delivered even when it has no fee offer, its offer is below the cost, or its tip is in a token with no price and under the automatic maximum (1% of the amount). An item with an offer goes through the delivery router, which pays the runner what the offer gives (the router is the only path that pays the tip, and a direct call to the bridge would leave the tokens at the router); an item with no offer goes to the bridge, as with `deliverWithoutOffer`. The loss limit does not apply. Items that pay go out first in a sweep, and the unpaid ones follow. `deliverWithoutOffer` stays the immediate rule for items with no offer. Each delivery logs `delivered_unpaid` with `messageId`, `waitedSeconds`, `gasUsed`, `costWei` and `chain`. |
| `runner.maximumUnpaidSpendPerDayWei` | The most wei that unpaid deliveries may cost in a rolling 24 hours, by the chain id of the destination, as text. The cost is the gas of the receipts (gross, before any tip the router paid) plus the layout calls of the item. The cap also covers the deliveries of unpriced tips at the automatic maximum (see "Why the unpaid cap covers unpriced 1% tips"). The runner keeps the spend in its state file, so a restart does not reset it. The runner reads the spend before each unpaid item, so the delivery that crosses the cap is the last one; after it the item is left out with the reason `unpaid-spend-cap` and a `unpaid_delivery_refused` warning. Defaults: `11155111` 50000000000000000 (0.05 ETH), `943` 1000000000000000000000000 (one million PLS). A chain with no entry and no default sends no unpaid delivery. A chain id in this map wins over the default. |
| `runner.deliveryRouter` | Default: `delivery_router` of the deployment file. This is the operator's allowlist, not a rule of the protocol: no contract of the bridge or the mediator names a router, and anyone may deploy one. The runner delivers to this router and to no other. At start the runner reads `DeliveryRouter.rewardAddress()` from it and logs the value. The runner uses that address only for its accounting and its display. The router decides where each tip goes, so the configuration names no reward address. When the read fails, the runner stops with an error that names the router and the chain. |
| `runner.multicall3` | The Multicall3 contract that batches the deliveries. Default `0xcA11bde05977b3631167028862bE2a173976CA11`, the canonical address. At start the runner refuses to run when the address holds no code. |
| `runner.maximumBatchSize` | The most items in one batch transaction. Default 5. |
| `runner.maximumBatchGas` | The most gas that the estimates of the items of one batch, with the light client update, may add up to. A delivery whose own estimate is above it is sent alone, with the gas it needs, and is never cut. Default 6000000. |
| `runner.tokenValuationsWei` | Deprecated and ignored. The runner prices tips from PulseX pools on PulseChain, as the dapp and the backend do (see "Prices and the tip verdict"). A file that still names it starts, and the runner logs `config_deprecated` with `key: "runner.tokenValuationsWei"`; remove the key. |
| `runner.deliveryGasFallback` | The gas that the runner assumes for one whole delivery (proof check, bridge, mediator, router) when it cannot estimate it: the first fee check runs before the proof exists, and a delivery that needs the light client update of its own batch cannot be estimated alone. A delivery that can be estimated (`eth_estimateGas` of `executeMessage`) uses its estimate. Default 1500000. A configuration that still names `proofCheckGas` or `executionGasFallback` is refused. |
| `runner.minimumPriorityFeeWei` | The smallest priority fee in wei, by chain id. A smaller fee, set by `priorityFeeWei` or suggested by the node, is raised to it, and the fee cap rises by the same amount. Chains 943 and 369 default to 10000000 (0.01 gwei): their validators skip a tip of 0.001 gwei or less, and such a transaction waits in the pool for good and holds back every later nonce of the runner. A chain id in this map wins over the default. |
| `runner.maximumPrerequisiteRounds` | The most layout calls that one delivery sends. Default 4. |
| `runner.prerequisiteGasFallback` | Gas that the runner assumes for a layout call that it cannot simulate before the call before it is mined. Default 300000. |
| `runner.maximumPrerequisiteSpendPerSweepWei` | Required. The most wei that the layout calls of one sweep may cost, counted at the worst case of each send. A sweep that reserved or sent a layout call counts toward `maximumDeliveriesPerSweep`. The example file uses 0.05 of the native coin. |
| `runner.maximumPrerequisiteSpendPerDayWei` | Required. The most wei that layout calls may cost in a rolling 24 hours. The runner keeps the spend in its state file, so a restart does not reset it. At the limit the runner sends no layout call until the window rolls. The example file uses 0.2 of the native coin. |
| `runner.maximumUnrecoveredPrerequisiteLossWei` | Required. The loss at which the runner stops sending layout calls, over a rolling 24 hours. A loss is the layout spend on an item that was then not delivered. The example file uses 0.1 of the native coin. |
| `runner.openDeposits` | Open the bridge on the destination chain while it is closed (see "Opening the bridges" below). Default `true`. |
| `runner.queuedReleases.enabled` | Call `releaseQueued` on the destination mediator when a queue of the forgery bound would pay now (see "Queued releases" below). Default `true`. |
| `runner.queuedReleases.maximumEntriesPerCall` | The most entries that one `releaseQueued` call pays. Default 5. |
| `runner.queuedReleases.maximumGasPerCall` | The gas cap of one `releaseQueued` call, by chain id. A chain with no entry uses 6000000. A call above the cap pays fewer entries. |
| `runner.prerequisiteLossRefusalSeconds` | After layout calls were paid for an item and the delivery did not follow, the runner does not try the item for this long. Default 1800. |

A secret is a reference: `env:NAME`, `op://vault/item/field`, or `{ "source": "store", "name": "..." }`. A secret value in
the file is refused. Every resolved secret is removed from every log line, error and outcome line, by value and by shape
(`vk_...`, `rpa_...`, bearer tokens, keys in query strings, `/rpc/<key>` paths).

## The publisher, step by step

For each direction of the setup file, every `pollSeconds`:

1. Read the stored head, its header root and the program key from the destination light client.
2. If the latest proof is at or below the stored head, drop it (`covered`). If the head moved to another slot, drop it (`head-moved`).
3. If the latest proof still starts at the stored head, post it again when the last post is `republishSeconds` old.
   A message lasts about 120 blocks on the board.
4. Otherwise decide by policy whether to prove: not after a failure inside `retryBackoffSeconds`; not within 120 seconds of
   a "nothing to prove" answer; yes when `proveWhenTransferWaits` and the indexer lists a `waiting_for_finality` item; yes
   when `intervalSeconds` have passed since the last proof (zero means never by time).
5. Run `zk-bridge-prover prove --route <route> --to stdout` with the remote backend. The bot writes the prover
   configuration file for one run into a fresh directory of mode 0700 (file mode 0600) and deletes it afterwards. The RunPod key
   goes to the child process only in the environment variable that the file names, never on the command line.
   Exit code 3 means nothing to prove. Any other failure waits for the backoff.
6. Check the package: the program key equals the light client key, the start equals the stored head. Encode the proof
   message (`encodeProofMessage` in `explorer/shared`). Save it to the state file. A crash after the proof loses nothing.
7. Grind the proof of work in a worker thread (`src/msgboard/grind-worker.mjs`), then post with `msgboard_addMessage`.

The state file `publisher-<pair>-<direction>.json` holds the latest proof and the last attempts. A restart continues
from it.

**Remote jobs.** The publisher knows only the interface `ProofSource` (`src/publisher/proof-source.ts`). Today it is
the prover binary with the remote backend against a load balancing endpoint: one `POST /prove` that answers when the
proof is ready, 30 to 75 seconds. A queue endpoint (submit, then poll, or a webhook) is a second `ProofSource` plus a case
in `remoteModeSchema` and `renderProverConfig`. Callers do not change. The setup file and the key handling stay as they are.

## The runner, step by step

For each direction:

1. Subscribe to the msgboard category (`MsgBoardWsClient.subscribeMessages` with the category filter). The client routes
   notifications by subscription identifier and reconnects after a close, for example the valve.city close after 60 seconds
   with code 4008. Each pass also reads `msgboard_content` for the category, to fill gaps.
2. For each message: decode it. Ignore it unless it names this pair and direction. Refuse it unless
   - the program key equals `programVKey()` of the destination light client,
   - the proof ends above the stored head,
   - the start slot and the start root equal the stored head,
   - `zk-bridge-prover verify` accepts the Groth16 proof for that key and those public values.
   A message is looked at once in five minutes.
3. Keep the proof for the sweep (see step 6). The runner posts `update(proof, publicValues)` on its own only when no batch
   carries it. It simulates first. A revert means that another party posted first: skip.
   - Read the call data of the message. A fee offer is a message to the mediator whose recipient is the delivery router and whose
     callback data is a `FeeDirector` (recipient, settings, limit, multiplier, callGas). No offer: skip, unless `deliverWithoutOffer`, or unless the item waited `deliverUnpaidAfterSeconds` (`runner.deliverUnpaidAfterSeconds`, in the config table).
   - Compute the fee with `DeliveryRouter.feeInfo(token, value, gasUsed, director)` at the current fee quote. Value it in wei
     of the destination's coin from the one price source (see "Prices and the tip verdict"), and judge it with the one tip
     verdict. A token with no price (no market, a testnet token, or PulseChain unreachable with no price from the last
     10 minutes) is judged by the automatic maximum: a tip of at least 1% of the amount pays and is delivered in the same
     sweep, after the priced items, while the daily unpaid cap (`maximumUnpaidSpendPerDayWei`) has room; a smaller one
     skips with `unpriced-tip-below-maximum`, and the unpaid rule may deliver it later. A token that does not answer
     `decimals()` is never paying (`unpriced-tip-below-maximum`). An item without a destination token skips with
     `no-price-for-fee-token`.
   - A message has no gas limit of its own: the bridge forwards all the gas it gets, and a delivery that runs out of gas
     reverts and leaves the message undelivered, so anyone can try it again. Until the delivery can be estimated, the assumed
     gas of the item is `deliveryGasFallback`.
   - A priced tip: gas cost = gas × (base fee + priority fee). Deliver only when the loss is under the limit: (cost − fee) × 100 is less
     than `maximumLossPercent` × cost. A fee at or above the cost always delivers, so a zero cost with a zero fee delivers. A fee below the cost is a loss. A loss of exactly the limit is left out, so a limit of 0
     delivers at break-even and not below. Otherwise skip with `loss-at-or-above-limit`. The first check uses the assumed gas (`deliveryGasFallback`) and needs no evidence. The
     second check uses the gas of the estimate.
   - Build the evidence with `zk-bridge-prover evidence`. The log index inside the receipt comes from the source receipt.
     When it holds no state of the source block and no node serves the multiproof route, the prover takes its fork proof
     from the indexer's proof archive before it downloads a whole state (`<indexerUrl>/api/proofs/fork-proofs`, `source.fork_proof_archive_urls`), checked against
     the source state root.
     Skip when the bridge shows the message as delivered.
   - Before the first layout call, estimate the gas of every layout call: simulate the first, and use
     `prerequisiteGasFallback` for a later call that cannot be simulated yet. Skip unless the fee covers the layout calls
     plus the execution (the assumed gas) at the current base fee plus priority fee, with the loss under the limit. Skip
     with `prerequisite-budget-exhausted` when the layout calls would take the sweep over
     `maximumPrerequisiteSpendPerSweepWei`, over the daily budget, or when the loss threshold is reached. The check prices
     the worst case of each call: its gas limit (the simulated gas plus 30 percent) times the maximum fee per gas that the
     send uses (twice the base fee plus the priority fee). No layout call is sent before these checks pass. The calls and
     the gas of this estimate are the approved set.
   - Send the layout calls that the evidence lists, one at a time, each after a simulation. Build the evidence again after
     each call, because the calls of one function are alternatives. Before each send the runner refuses (a) a call that is
     not in the approved set (`prerequisite-not-approved`), (b) a simulation that wants more gas than the estimate
     assumed (`prerequisite-gas-above-approval`), and (c) a send whose worst case would take the spend over a cap
     (`prerequisite-budget-exhausted`). The runner writes the worst case to the state file before it broadcasts, and
     replaces it with `gasUsed` times `effectiveGasPrice` when the receipt arrives. A send that throws, or a receipt that
     never arrives, leaves the worst case charged, because the transaction may be in the pool.
   - An item with a fee offer that passed the steps above waits as ready. After the sweep prepared all items, the ready
     items go to the delivery router in as few batches as `maximumBatchSize` and `maximumBatchGas` allow, oldest first. Each
     item counts with its estimate: `eth_estimateGas` of `executeMessage(proof)` at the router, once the layout calls are
     done, plus 20000 for the call and the result of Multicall3. An item whose delivery cannot be estimated alone (it may
     need the light client update of its batch) counts with `deliveryGasFallback`. The counted gas of the items of a batch
     adds up to at most `maximumBatchGas`. An item whose own estimate is above that
     maximum is never packed: it goes alone in a transaction of its own, after the batches, with the gas it needs.
     When the node refuses to run it (the block gas limit), the item skips with `message-gas-above-batch-maximum`. An item
     without an offer (`deliverWithoutOffer`) is not batched: it goes straight to the bridge with its own simulation.
5. Send a batch through Multicall3 (`aggregate3`, failure allowed on each call). The first call is `update(proof, publicValues)`
   at the light client when an update is offered. Each other call is `DeliveryRouter.executeMessage(proof)`.
   Any account may send that call. The router pays every tip to its own reward address, so a copy of a delivery gains the
   copier nothing. When the router cannot deliver the tokens to a recipient, it hands them to its `failedDeliveryAddress`.
   Before the send the runner simulates the batch and drops what cannot go:
   - It reads the result that the simulated call returns for every call. A message that the bridge shows as delivered
     (`AlreadyDelivered`) is dropped and final (`already-delivered`). A message whose anchor the light client has not stored
     (`AnchorNotStored`) is dropped with `anchor-not-stored`, and the next sweep tries it again. A delivery that ran out of gas (`InsufficientGas`,
     `CallOutOfGas`, `ReleaseOutOfGas`) reverts and leaves the message undelivered: it is dropped with `insufficient-gas` and
     tried again in a later sweep. A delivery whose simulation reverts is a skip with a reason, never a final failure. Any other revert is dropped with `simulation-reverted`, the name of the error and the hash of
     the revert data.
   - It measures each remaining item at the router (`executeMessage`, sent to the router itself). The gas estimate of
     the batch is no use, because a call that fails does not revert the batch, so an estimate settles on a gas amount at
     which calls fail. The gas of an item in a batch is its single gas plus 20000 (the call and the result of Multicall3).
   - It adds up the measured gas of the items and of the update. Items at the end of the batch that would take the sum
     over `maximumBatchGas` leave the batch with `batch-gas-above-maximum` and are tried again later. The first item always
     stays.
   - It splits the gas of the update among the items by their gas, so that each item carries its share of the update in its
     cost. It judges the fee of each item again at that gas against that cost. Items whose loss reaches the limit leave the
     batch. When the set changed, the runner simulates the smaller batch again, at most three times, and the update is
     split among the items that stay.
   - The gas limit is the sum of the estimates of the items and of the update, plus 30 percent. No setting cuts it. The
     runner reads the result once more under this limit, so that a limit that is too short shows as failed calls.
   - It sends only a batch in which every remaining call succeeds and every item pays. A single item uses Multicall3 too.
   Before the send the runner reserves the worst case of the whole transaction in the state file (list `deliverySpend`) and
   replaces it at the receipt with the actual cost. A send that throws leaves the reservation charged. This list appears in
   the rolling spend of the logs (`delivery_batch_mined`) and does not count toward `maximumPrerequisiteSpendPerDayWei` or
   the sweep cap: those bound gifts to other senders, and the fee repays a delivery.
   Multicall3 writes no event and keeps no revert data, so the runner reads the events of the bridge in the receipt. An item
   is `delivered` when the bridge wrote `AffirmationCompleted` for its message identifier. It has the same `transactionHash`
   as the others, and its share of the gas and cost by its assumed gas. The fee tokens of an item are the transfers to the
   reward address from the release of its tokens to the router up to the next release, so they are exact for each item. An
   item without that event failed in the mined block (`batch-result-missing`). The cost share of the items that did not
   execute is an unrecovered loss (`delivery_batch_loss`). A transaction that reverts as a whole fails every item
   (`transaction-reverted`), and its whole cost is a loss.
6. The light client update. A proof that passed step 2 waits for the sweep that follows at once. When a batch follows, the
   batch carries the update as its first call, to the light client, and the runner posts no update of its own. A stale
   update fails alone in Multicall3 and does not revert the batch.
   - The gas of the update counts as cost. Each item carries a share of it, split by gas. An item whose loss with that
     share reaches the limit skips with `loss-at-or-above-limit`. When no item stays, no batch with the update is sent, and
     the runner posts the update alone, as before.
   - When the light client would refuse the update in the simulation (`HeadNotAdvancing` means that the head is at or past
     it), the update is left out of the batch and not offered again.
   - When no batch is sent, the sweep posts the update alone with its own simulation.
   The outcome of the update is a line of kind `update`: `posted` (the light client wrote `HeadUpdated`) or `skipped` with the reason.
   If the final check fails after layout calls were sent, the runner logs `prerequisite_loss` with the item and the lost
   wei, records `prerequisiteCostWei` in the skip, and does not try the item again for
   `prerequisiteLossRefusalSeconds`. Any error after a layout call was attempted counts the same way: the item
   counts toward `maximumDeliveriesPerSweep`, waits out the refusal window, and its charge is a loss. Layout rows help
   every sender, so the sweep cap, the daily budget, the loss threshold and the count toward `maximumDeliveriesPerSweep`
   bound the loss that an attacker can cause with items that pass the first check only. When the daily budget or the loss
   threshold is reached, the runner logs `prerequisite_spending_paused` with the time at which the window rolls enough to
   resume. It skips items that need layout calls with `prerequisite-budget-exhausted` and still delivers items that need none.
   No transaction is sent without a simulation of the same call that succeeded.
7. Record the outcome.

**Outcomes.** Every decision is a log line (`delivery_outcome`, `delivery_skipped`, `update_posted`, `update_skipped`) and a
line in `stateDirectory/outcomes-<pair>.jsonl`. Fields: `time`, `kind` (`delivery` or `update`), `pair`, `direction`,
`status` (`delivered`, `skipped`, `failed`, `posted`), `reason` (new: `insufficient-gas`, `batch-gas-above-maximum`, `anchor-not-stored`, `batch-did-not-settle`, `batch-result-missing`), `messageId`, `transactionHash`, `gasUsed`, `gasCostWei`,
`prerequisiteCostWei`, `feeWei`, `feeExpectedWei`, `feeReceivedTokens`, `path` (`delivery-router` or `bridge`). Amounts are
decimal strings. A skip is written once for each change of reason, not once for each pass. The state file
`runner-<pair>-<direction>.json` holds the items that need no second look, the layout spend and losses of the last 24 hours,
and `depositsOpen` once the bridge of the destination chain is open.

### Prices and the tip verdict

The runner, the backend's batching and the dapp price tokens and judge tips with one module of `@zkb/core`
(`token-pricing.ts`, `tip-verdict.ts`), so the three never disagree on whether a tip pays (owner, 2026-11-09: "where are
the prices coming from?").

- **The price source.** PulseX pools on PulseChain, read through the runner's PulseChain RPC (the pair's chain 369
  side), every read of a sweep pinned to one block: PLS/USD from the stablecoin pools, a token from its deepest WPLS pool
  (at least $10k deep), an Ethereum token through its Omnibridge copy, a zkb.fi copy through its home token. A tip's
  value in wei is the token's dollar price over the destination coin's; the wrapped native coin is exactly one for one.
  A testnet pair has no PulseChain side and reads nothing: every testnet token has no market.
- **The four states.** `known`; `stale` (PulseChain does not answer now, and the last price, at most 10 minutes old, is
  used); `no-market` (no pool deep enough, a testnet token); `unreachable` (no answer and no recent price). A tip is
  priced only when the token and the destination's coin are both `known` or `stale`.
- **The verdict.** A priced tip `pays` when the runner's loss stays under `maximumLossPercent` of its gas cost, else it
  is `below-cost` (`loss-at-or-above-limit`). An unpriced tip is `unpriced-at-max` when it is at least the frontend's
  automatic maximum, 1% of the amount (`DEFAULT_CAP_WAD` of `@zkb/core`, the one constant): it counts as paying and the
  runner delivers it straight away (owner: "yes, deliver straight away"), under the daily unpaid cap (see "Why the unpaid
  cap covers unpriced 1% tips"). Below that it is `unpriced-below-max` (`unpriced-tip-below-maximum`): not paying, so
  `deliverUnpaidAfterSeconds` applies. A token whose `decimals()` cannot be read is `unpriced-below-max` whatever its tip.
- **Why the unpaid cap covers unpriced 1% tips.** Anyone can mint a token with no market and bridge it with a 1% tip in
  that token. Without a bound the runner would pay real gas for each such delivery, and a script repeating it would
  drain the runner's wallet. So the main pass hands an `unpriced-at-max` item to the capped pass of the same sweep
  (internal reason `unpriced-tip-at-maximum`, not written to the outcome file), which delivers it while
  `maximumUnpaidSpendPerDayWei` of the destination has room and charges the receipt's gas and the item's layout calls to
  that cap, exactly as an unpaid delivery. Each such delivery logs `delivered_unpriced` with `messageId`, `tipToken`,
  `tipTokens`, `gasWei`, `costWei` and `chain` (`tipToken`, because the log redactor blanks any field named `token`).
  When the cap is full the item is skipped with `unpaid-spend-cap`, logged once while it stays refused; a chain with no
  cap delivers none. The hourly unpaid rule and unpriced 1% tips share one cap, so size it for both. The backend still
  proves such a message's batch at finality, inside its GPU budget per direction (no liveness bypass).
- **Which profit rule applies where.** The runner judges its own spend: `runner.maximumLossPercent`, the tip against the
  gas it pays (with its share of a light client update). The backend judges when a proof is worth starting early:
  `watch.profitMargin`, the fees the fee address takes against the proof plus the delivery gas of each message. The
  dapp's low-tip warning asks for twice the total cost (`COST_MARGIN`). The unpriced rule is the same in all three.

### Opening the bridges

Both bridges start closed. A bridge opens for good with `openDeposits(proof)`, which anyone may send. The proof shows that the
bridge's own light client stored a block of the other chain, and that the other chain's light client had already stored a
head in the state of that block. So the runner of the direction S to D, which posts the updates to the light client on D,
opens the bridge on D. It can do that once the light client on S has its first update (from the runner of the other
direction, or anyone), and the light client on D then stores a block of S that comes after it.

With `runner.openDeposits` on (the default), each direction of the runner checks the bridge on its destination chain at
start and after each pass, and also right after an update of its own is mined:

1. When the state file says open, nothing happens, for good.
2. It reads the head of the light client on D. When no attempt used a newer head, it waits (unless the last failure was
   an RPC failure, which has its own timer, see below): the proof needs a block that a node still serves the state of, and
   a logic failure on an old head fails again.
3. It reads `depositsOpen()` and logs `deposits_open_checked` (`bridge`, `headSlot`, `open`). Open: it writes
   `depositsOpen: true` to the state file and stops checking.
4. It runs `zk-bridge-prover opening-proof --route <D>_to_<S>`. For the prover this bridge is the source bridge of the
   opposite route. With the default slots the prover takes the head of the light client on D, and runs `eth_getProof` on
   S (the remote RPC of that route) at the block of S that the head stored, the newest one. It logs `deposits_opening`
   (`route`, `remoteSlot`, `storedSlot`, `remoteBlockNumber`).
   Before the prover runs, the runner asks the explorer indexer's proof archive (`GET /api/proofs/storage/...` on
   `runner.indexerUrl`) for the `eth_getProof` answer at the block of that head. It uses an entry only if it proves the
   requested account, block and stored slot's key (not the ones the entry names) against the block's state root, with a
   block hash that is not zero. When it does, the runner copies it into its proof cache so the prover reads it there. The proof
   prefetcher reads in the same order: archive first, the local cache second, a node last. A failure is logged as
   `deposits_opening_cache_failed` or `proof_archive_unavailable` and changes nothing else (docs/proof-archive.md).
5. It simulates `openDeposits` with `eth_call`. A revert sends nothing. It sends from the runner's signer, with the runner's
   priority fee settings (0.01 gwei or more on chains 943 and 369), through the same queue as its other transactions, and
   logs `deposits_opened` (`transactionHash`, `gasUsed`).

A failure logs `deposits_open_failed` (warning) with `reason` (`read-failed`, `proof-failed`, `wrong-target`,
`simulation-reverted`, `send-failed`, `transaction-reverted`), `failureClass`, `detail` and `retryAfterSeconds`. What happens next
depends on the class:

- **`rpc`: the node could not answer now.** These are reads that fail, and a prover error whose text names a proof window
  ("distance to target block exceeds maximum proof window"), a timeout, a connection error, HTTP 429 or 5xx, "header not
  found" or a rate limit. The head is not at fault, and the block it stored becomes provable the moment the provider
  widens its window, so the opener retries the **same head on its own timer**, independent of new heads: after 30 seconds,
  doubling to 10 minutes, each delay shortened by up to 25 percent of random jitter. Each retry logs `deposits_open_retry`
  (`reason`, `reasonClass`, `attempt`, `retryAfterSeconds`). It goes on until the bridge opens or a newer head arrives; a
  newer head is used at once (the next check after it, without waiting for the timer) and starts the count over. A retry
  starts like any attempt, with a read of `depositsOpen()` and the simulation, so the bridge is opened once.
- **`logic`: the attempt itself was wrong or reverted.** These are `wrong-target`, `simulation-reverted`,
  `transaction-reverted`, `send-failed` and a prover error that no RPC pattern matches. No timer: the next attempt waits for
  a newer head of the light client and a backoff of 60 seconds that doubles with each failure up to 30 minutes. A failed
  send is a logic failure on purpose: the transaction may be in the mempool, and a blind retry could send twice. Until the
  other light client has its first update the prover refuses with "it needs its first update"; that is the same wait.

Neither class loops: an attempt never repeats within its delay, the polls of the runner do not touch a head that waits for
its timer, and a bridge that reports open (or the state file's `depositsOpen`) ends all retries for good. The timer does not
keep the process alive, and the runner cancels it when it stops.

**The raw header of the remote block.** Besides `eth_getProof`, the proof needs the exact header of that block of S, which
the prover asks with `debug_getRawHeader` (a Gloas header on Sepolia has fields that the block JSON does not show, so a
rebuild from the JSON hashes to another value). One node rarely does both: on 2026-11-01 the keyless Sepolia node with
enough proof history (`ethereum-sepolia-rpc.publicnode.com`, about 100 blocks) answers -32601 for `debug_getRawHeader`, and
the keyed node that serves it keeps too short a proof window. So a chain may name **header RPCs**: point
`chains.<chainId>.headerRpc` of `prover-setup.json` at a reference that holds a comma separated list of execution RPC URLs,
or set `EXPLORER_HEADER_RPC_URL_<chainId>` in the environment of the bot:

```json
"chains": {
  "11155111": {
    "rpc": { "source": "environment", "variable": "EXPLORER_RPC_URL_11155111" },
    "beacon": null,
    "headerRpc": { "source": "environment", "variable": "EXPLORER_HEADER_RPC_URL_11155111" }
  }
}
```

The prover file then gets `header_rpc_urls = [...]` in the destination section of each route whose destination is that
chain (the `opening-proof` command reads the remote header there), and in the source section of each route whose source
is that chain (the `evidence` command reads the header of a Gloas source block there). The prover asks the main RPC
first, then each header RPC in order, only for `debug_getRawHeader`; `opening-proof` then tries the rebuild from the JSON,
which cannot give a Gloas header, so `evidence` has no such last step. Every header must hash to the block hash that the own light client stored, so a header RPC is never trusted:
a wrong one is refused and the next is asked. When all fail, the error names each source (`destination.rpc_url`,
`destination.header_rpc_urls[0]`, ..., the rebuild from JSON; or `source.rpc_url`, `source.header_rpc_urls[0]`, ... for
`evidence`) with its cause and no URL. Header RPC URLs can carry a key;
each URL and its key-like parts are removed from every log line.

**The proof cache.** Owner, 2026-11-01: "and if the proofs get harder to compute the further back one has to go simply
based on the rpc recomputing it, then we should also be caching the proofs right? as in, starting now". A node answers
`eth_getProof` only inside its proof window (measured on 2026-11-01: about 64 blocks on the public Sepolia node, and flaky;
about 128 on the public chain 943 node; 4096 or more on the official chain 943 RPC; valve refuses every historical depth).
The head that the light client on D stores is a finalized checkpoint of S, about two epochs old when it is stored, so its
block is often outside the window by the time the opener asks. So while the bridge on D is closed and
`runner.openDeposits` is on, each direction also runs a **proof prefetcher** (`createProofPrefetcher` in
`@zk-bridge/shared/prover`, one step per slot of S):

1. It follows the head of S. At each epoch boundary it takes the checkpoint block: the block of the epoch's first slot, or,
   when that slot is empty, the latest block before it (slot = (timestamp - genesis) / seconds per slot, with the genesis
   time and the slot length read from the light client on D, which tracks exactly that grid). It looks at most 16 blocks
   behind the tip.
2. At that block it reads `head()` of the light client on S and runs the same `eth_getProof` that `opening-proof` runs: the
   light client on S, one storage key, `keccak256(abi.encode(head, 3))`. It tries 3 times, 2 then 4 seconds apart, and logs
   `proof_prefetch_retry`, then `proof_prefetched` (`chainId`, `blockNumber`, `blockHash`, `storedSlot`, `attempts`) or
   `proof_prefetch_failed` (warning). No log line holds a URL: an error keeps only the host of each URL in it.
3. It writes the node's raw answer to `<stateDirectory>/proof-cache/<chain id of S>/<light client>/<block>-<hash>.json`
   and keeps the 256 newest entries of each chain (over a day of epochs) plus the entry of the head the light client on D
   stores now (`proof_cache_pruned`).
4. Once the state file says open it logs `proof_prefetch_stopped` and reads nothing more.

The prover file of `opening-proof` names the cache as `proof_cache_dir` in its destination section. The prover reads the
entry for the block of the stored head before it asks a node (`proof_cache_hit`, `proof_cache_miss`), and verifies the
cached answer against the state root of the header exactly as it verifies a live one: the cache is not trusted. An entry
that does not verify is logged as `proof_cache_refused` and the prover asks the node as before. A head whose block was
never prefetched (the runner was down at that epoch) still depends on the node's window; a later head is prefetched.

### Queued releases

The forgery bound holds back a release that exceeds the allowance of its window. The release waits in a queue on the destination mediator, and anyone may pay the queue with `releaseQueued(token, maxEntries)`. Such a release carries no relayer tip, so no one else has a reason to make the call. The runner makes it.

Each sweep of a direction, after its deliveries, the runner:

1. Lists the tokens that have waiting entries, from the indexer (`GET /api/queued-releases?chainId=...`).
2. Reads each queue on the destination mediator: `queueLength`, `queueHead`, `allowanceRemaining`, the window from the timestamp of the latest block and `boundWindowSeconds`.
3. Calls only when the call would pay something: an entry waits, the window allows a release of the token, and the runner has not called this queue in this window. A second call in the same window happens only when the last call paid as many entries as it asked for (the head moved by that count and entries still wait). A new window allows a call at once.
4. Estimates the gas of the call with `eth_estimateGas`. A revert skips the queue. A gas estimate above `runner.queuedReleases.maximumGasPerCall` for the chain halves the entry count until the call fits; one entry above the cap skips the queue.
5. Checks the daily cap of unpaid spend of the chain (`runner.maximumUnpaidSpendPerDayWei`). A call is unpaid spend. A chain with no cap sends no call.
6. Sends the call from the runner's signer, waits for the receipt, and records the call in the `queuedReleases` list of the state file (by `chainId:token`, with the window and whether it stopped at its entry limit) and its cost in the `unpaidSpend` list.

Logs: `queued_release_sent` (with the gas used and the cost), `queued_release_reverted`, `queued_release_skipped` (with the reason), `queued_release_idle` (debug, one line per queue the sweep did not call), `queued_release_failed`. A failure of the indexer listing is logged and the sweep sends nothing that pass. Set `runner.queuedReleases.enabled` to `false` to turn the sweep off.

Known limit: the list of tokens comes from the indexer. A queue that the indexer has not yet indexed waits until it has.

## The traffic bot

Owner: "we should start out with a minimum of 1 proof/hour. this will help with keeping things current on both chains
and giving us a benchmark to check against. we need to mint tokens on both sides too to test the bridge's utility" and
"and then setup bots to move said tokens back and forth".

The test tokens are `tUSD` (6 decimals) and `tTKN` (18 decimals), deployed on each chain by
`script/testnet/DeployTestTokens.s.sol` (docs/testnet-run.md, "Test tokens and traffic"). Their bridged copies carry the
prefix `z` (`ztUSD`, `ztTKN`). The script writes the test token file that `traffic.tokensFile` names.

Owner, later: "seems like it would be best to have these proofs be posted if and only if they have erc20s moving across
the bridge. otherwise they are useless. so perhaps we should be doing bridges 4x/hr".

Owner, later still: "perhaps the cadence that we should use is something like choose a number, 0-3, and that is how many
bridges will be initated through the course of an hour. 0 because sometimes there will be no bridges. up to 3 because
sometimes there will be multiple. we still use the profitability check because testnet gets us nothing, and that gets us
<$40/month costs for proving + some gas money which we can get from faucets."

At the start of each clock hour (UTC) each direction draws a count uniformly from `cadence.minPerHour` to
`cadence.maxPerHour` (0 to 3 by default) and that many send times uniformly at random inside the hour, sorted, at least
`cadence.minGapSeconds` (300) apart. The two directions draw independently, so some hours hold no send, some hold up
to three in each direction. The bot logs `traffic_hour_planned` (direction, hour, count, times) at each hour start. The
plan is written to the state file before the first send, so a restart in the middle of an hour resumes the same plan and
never sends a time twice. An hour that passed while the bot was down is not caught up: what it still held is dropped and
logged as `traffic_hour_skipped` (direction, hour, planned, unsent, hoursMissed), and the current hour gets a new draw.
A time that came while the bot was down, inside the same hour, sends late (never closer than the gap to the last send).
The source of randomness is injectable (`TrafficOverrides.random`); the tests seed it.

The old keys `intervalSeconds`, `jitterSeconds` and `directions.*.offsetSeconds` are accepted and ignored, with one
`config_ignored` warning at start, so a configuration from before still starts. A send:

1. Lists what can move from the source chain: the test tokens native there, and the copies there of the destination's
   test tokens. Each draws an amount between `amount.minimum` and `amount.maximum` (in hundredths of a token; a copy
   never more than its balance).
2. Keeps balances in their band. A native token goes out only while its home balance stays at or above
   `balance.minimum` after the send. A copy goes home first when its native token is below `balance.minimum` at home; a
   native token goes out first when its home balance is above `balance.maximum`. Otherwise the pick is uniform.
3. Approves the mediator once for the largest amount, when the allowance is short (test tokens only).
4. Confirms the deposit gate of the source chain when it enforces and nobody confirmed the epoch of the next block
   (Sepolia): `ensureGateConfirmed` of `@zk-bridge/shared` (from `@zkb/data`) reads the gate, builds the evidence from the
   beacon API of `gateBeaconUrls`, checks it with the contract's rules against the beacon root on chain, and simulates
   `confirm` from the wallet. The bot sends that as its own transaction and logs `gate_confirmed` (direction, chain, gate,
   epoch, `forkVersion`, `transactionHash`, gas, `validUntil`), then relays. In the first slot of an epoch no header of it
   is on chain yet: the bot waits a slot, at most three times. A gate that does not enforce (chain 943, which detects) or
   an epoch that someone confirmed costs only the reads of the gate. The bridge calls the gate on a send only, so the runner's
   deliveries and updates never need a confirmation.
5. Relays with `relayTokensAndCall` to the delivery router of the destination, with the dapp's default tip:
   `defaultTip` of `@zk-bridge/shared` (the share mode, 0.1 percent of the amount, `tipPercent`), the traffic wallet as
   recipient. The terms carry no follow-up call, so the send passes `routerCallbackGas({})` as `callbackGas`: the gas that
   the router gets on the destination for its own work. When the copy does not exist on the destination yet, the delivery
   deploys it, and the send needs no gas number for that: whoever delivers brings the gas. A delivery that runs out of gas
   reverts and stays undelivered.
6. Simulates each transaction first and keeps `minimumNativeWei` of the chain: a send whose worst case (gas limit times
   maximum fee) would take the native balance below it does not go.

Every attempt is a log line: `traffic_sent` (direction, symbol, kind, `tokenAddress`, amount, `transactionHash`, `messageId`,
`deployMessage`, `deploysCopy`, `callbackGas`, gas), `traffic_approved`, `traffic_skipped` with a reason, or `traffic_failed` (an error, for example
an endpoint that does not answer; the next poll tries again). At start `traffic_tokens` lists each test token with the
address of its copy on the other chain. The test tokens have no market, so the runner judges their tips by the automatic
maximum: a tip of `tipPercent` 1 or more is delivered straight away while the daily unpaid cap has room, a smaller one
(the default 0.1) after `deliverUnpaidAfterSeconds`.

| Reason | Meaning |
|---|---|
| `no-eligible-token` | No candidate can go; `candidates` says why for each (`home-balance-at-minimum`, `copy-balance-below-amount`). |
| `native-below-reserve` | The worst case of the approval, the confirmation of the gate (`step: "gate-confirm"`) or the relay would take the native coin below `minimumNativeWei`. |
| `gate-evidence-failed` | No confirmation of the gate: `code` names why (`simulation-reverted`, `beacon-request-failed`, `no-proof`, ...; `detail` holds no URL). Nothing was sent. |
| `gate-epoch-has-no-header` | The gate needs a confirmation and no header of the epoch came on chain in three slots. |
| `gate-confirm-reverted` | The confirmation was mined and reverted (another sender confirmed first does not revert: `confirm` then does nothing). |
| `gate-sealed` | The gate of the source chain is sealed for good. |
| `gate-not-confirmed` | The relay still met `ForkNotConfirmed`: the epoch turned between the confirmation and the relay. The next attempt confirms again. |
| `deposits-not-open` | The source bridge is still locked. |
| `no-delivery-router` | The deployment names no delivery router on the destination. |
| `approval-simulation-reverted`, `relay-simulation-reverted` | The node refused the call; `error` names the error when an ABI knows it. |
| `approval-reverted`, `relay-reverted` | The transaction was mined and reverted. |

**Deploy messages.** Until a copy of a native token came home once, the mediator sends every relay of it as a deploy
message (`traffic_sent` marks it with `deployMessage: true`, and `deploysCopy: true` while the copy has no code yet).
The runner prices it in the copy that the token factory predicts, with the decimals of the home token, and the mediator
reuses a copy that exists, so the bot keeps sending the token. It does not wait for a copy to come home: while the way
home is closed (deposits not open yet), that wait would stop all traffic, and with it the proofs that open the way home.

An attempt uses up its planned time, sent or skipped. The time is marked in `stateDirectory/traffic-<pair>.json` before the
first transaction leaves, so an attempt whose receipt never arrives is not sent twice. `--once` sends in each enabled
direction at once, whatever the plan, and leaves the plan as it was. A state file from before the hourly plans still
loads; its old fields are dropped.

| Field of `traffic` | Meaning |
|---|---|
| `signer` | As `runner.signer`. On the app server `env:TRAFFIC_PRIVATE_KEY`. |
| `tokensFile` | The test token file. |
| `tokens` | By symbol: `amount` and `balance`, each `{ "minimum", "maximum" }` in whole tokens as text. |
| `cadence` | `{ "minPerHour", "maxPerHour", "minGapSeconds" }`, defaults 0, 3 and 300. Refused: a maximum below the minimum, a negative number, and a maximum that cannot fit in an hour with the gap between its sends (`(maxPerHour - 1) * minGapSeconds` must be under 3600). |
| `pollSeconds` | Seconds between two looks at the clock. Default 60. |
| `directions` | `first-to-second` and `second-to-first`, each `{ "enabled" }`. Default: both on. |
| `intervalSeconds`, `jitterSeconds`, `directions.*.offsetSeconds` | Removed. Accepted, ignored, `config_ignored` warning. |
| `tipPercent` | The tip as a percentage of the amount. Default `0.1`, the dapp's default. |
| `newCopyGasLimit` | Removed. A send passes no gas limit. A configuration that still names it loads, and the value is ignored. |
| `gateBeaconUrls` | By chain id: the beacon API whose state proofs confirm the gate. It needs the compact multiproof endpoint of Lodestar; the public `https://lodestar-sepolia.chainsafe.io` serves it. Default: the beacon URL of the pair (`EXPLORER_BEACON_URL_<chain id>`). Set `"11155111"` on the testnet. |
| `minimumNativeWei` | Required, by chain id, for each chain of the pair. |
| `priorityFeeWei`, `minimumPriorityFeeWei`, `receiptTimeoutSeconds` | As in the runner. Chains 943 and 369 never tip below 0.01 gwei. |

## msgboard size limit

The proof message is 823 bytes: version, pair, direction (3), program key (32), start slot and root (40), new slot and
root (40), public values (352) and proof (356). The difficulty grows by 10,000 for each byte, so the message adds about 8.2
million to the base of 2^24.

The limit: 8 KiB (8192 bytes) per message. Sources: the node implementation of the board in `erigon-pulse`
(`msgboard/msgboardcfg/config.go`, `MsgSizeLimit: 8 * 1024`, flag `--msgboard.msgsize.limit`), and the mock node of
`@msgboard/hardhat` (`messageSizeLimit: 8n * 1024n`). The sdk README says only that the board has a size cap. The
reth fork of the valve.city nodes is not on this machine, so the live limit of the valve.city nodes is not verified. The publisher
refuses a payload over `maximumMessageBytes` before it grinds. The board also caps the total size and count of messages,
and drops new messages when a burst fills it.

## Tests

Unit tests (`test/unit`, no network, no chain, no secret): the codec lives in `explorer/shared`; here are the publisher
decisions (nothing to prove, republish timing, stop when covered, restart, failure backoff, key handling) with a fake prover
script and a fake board; the runner decisions (bad proof refused, wrong start head refused, behind then update, fee below
margin skipped, fee above delivered, simulation revert skipped, layout calls first, never send without simulation) with
fakes for chain, indexer and prover; the board client against a fake node and a fake socket node, including a close with
code 4008; the real grind worker; the real `zk-bridge-prover verify` against a real Groth16 proof.

Integration test (`test/integration/stack.test.ts`): a local Anvil chain with the real `BeaconLightClient` and the real
`DeliveryRouter`. See the header of the file for what is real and what is synthetic: the update values and the proof (no beacon
chain exists on the local stack), the prover (a script), the msgboard node (in this process), and the mediator and bridge
(a stub that releases tokens to the real router).

## Limits and open items

- Dependencies: `explorer/terminal` keeps its own lockfile and is not a workspace dependency. The runner imports the
  signers of the terminal by path (`src/signing/open-signer.ts`). Move them to `explorer/shared` when the terminal joins
  the workspace.
- The first fee check assumes `deliveryGasFallback` for the whole delivery. Calibrate it from `gasUsed` in the outcome file.
- A fee paid in the native coin (unwrap) has no receipt log, so `feeReceivedTokens` is null. `feeExpectedWei` still holds the promise of `feeInfo`.
- The runner posts `update` without a fee check. It costs gas and earns nothing by itself.
- A real delivery needs the prover to build evidence against a beacon node and the source chain node, which must serve `eth_getRawTransactionByHash`.

## Refused and parked releases

- A delivery whose release the token refuses reverts with `ReleaseRefused`. The runner skips it as `release-refused`, records no loss, and looks at the message again after one hour (`RELEASE_REFUSED_RETRY_MILLISECONDS` in `src/runner/runner.ts`). The message stays undelivered until the refusal ends.
- The queued-release pass also retries parked entries. For each token whose `parkedTotal` is above zero, it simulates `releaseParked` for each parked entry (listed by the indexer with `state=parked`) and sends only the calls that simulate. It uses the same `maximumGasPerCall` and unpaid spend cap as `releaseQueued`, and the gas limit of each send is the simulated gas plus the usual margin. A mediator without the parked views (an older deployment) has no parked entries, and the pass does nothing.
