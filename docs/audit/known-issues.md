# Known issues, accepted risks and open items

This file lists what we already know. Each entry has three parts: what it is, why we accept it or what is left to do, and where to read more. Please do not report these as new findings unless you think the reasoning is wrong. If you do, say why.

Terms (SP1, SSZ, RLP, BLS, EIP) are explained at the top of [`README.md`](README.md).

Where two documents disagree, the code wins, and in `docs/hardened-build-contract.md` the latest dated section wins. Some older documents are stale; the team keeps a list and is fixing them.

## Read first: `DeliveryRouter.sweep` is not a drain

- **What it does.** `DeliveryRouter.sweep(token)` can be called by anyone. It sends the router's whole balance of one
  token to `failedDeliveryAddress`, an immutable set at deployment, and emits `Swept`. When the token refuses the push,
  it emits `HandOffRefused` and the tokens stay.
- **Why it exists.** A delivery through the router receives and pays out in one transaction, so the router holds
  nothing between deliveries. A balance appears only from tokens sent to the router with no delivery (a plain
  transfer, or a relay to the router without a callback) or from a hand-off the token refused. With no owner and no
  claim path, `sweep` is the only way such tokens leave, and they can only go to the one fixed address. Since round 3
  of the code review, a delivery's follow-up call runs from `RouterCaller`, not from the router, so a call cannot spend
  stray tokens the router holds either (on main; on testnet after the layer redeploy, 2.4).
- **The address.** On Sepolia and PulseChain testnet v4 it is the deployer wallet
  `0xF71cBAA5a165fad2FfFf6B0D68E84D67b1f75eAc` (read from both routers on 2026-11-20). The mainnet address is open
  (2.12).
- **Link.** `src/hardened/mediator/DeliveryRouter.sol` (`sweep`, `_push`), 1.20.

## 1. Accepted risks and user decisions

### 1.1 No refunds (H-09)
- **What.** A message sent just before an unsupported fork, or a release that the token refuses, is never refunded on the source chain.
- **Why accepted.** User decision (2026-10-22). A refund without a cross-chain cancellation proof lets one deposit be paid twice: once on the destination and once as a refund. Leaving refunds out removes that path.
- **Link.** [`README.md`](../../README.md) "Open items"; [`docs/red-team-revision-2.md`](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md) "H-09 — Out of scope".

### 1.2 A refused release waits; only a refused bridged mint is final
- **What.** Since the mediator redeploy of 2026-12-11: when a native token refuses the transfer to the recipient (block list, pause, revert, gas burn) on a direct release, the delivery reverts with `ReleaseRefused` and the message stays pending, so anyone can retry it later. When a token refuses the head of a queue, that entry is parked (`ReleaseParked`); it stays owed to the same recipient, the queue goes on, and anyone can retry it with `releaseParked`, which pays only that recipient. Parked entries have no priority over new releases. `ReleaseFailed` now happens only when a bridged copy cannot be minted to the recipient (the zero address). The mediator still has no fallback address: a token that refuses a recipient forever keeps that value owed and unpaid.
- **Why accepted.** Owner, 2026-12-11: "why shouldn't we just fail out if the token transfer fails", then "go". Before, the user decision of 2026-10-27 ("If tokens get stuck, they are stuck for good") made a refused release final; that is superseded for native tokens.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Refusals and parked entries (decision 2026-12-11)".

### 1.3 Outflow: the forgery bound (G-01) — merged, live on the testnets, not - **Status.** Built 2026-11-25, merged into `main` 2026-12-04 (`e3b2217e`). The per-token schedule (`f9e5709e`, merged in `dd4373bd`) and the refused-release rule of 2026-12-11 (a refused direct release reverts; a refused queue head is parked) are live on the testnets since the mediator redeploy of 2026-12-11 (built from `37db7e7d`; [`docs/redeploy-2026-12-11.md`](../redeploy-2026-12-11.md)). Not audited. The flat share of 2026-12-04 is superseded by the schedule below.  below. Decided 2026-12-04 (10% per 24 hours; smallest matured base over 7 windows, built on a branch 2026-12-05, not merged): [`2026-12-04-forgery-bound-decision.md`](../decisions/2026-12-04-forgery-bound-decision.md). Without the bound, a forged header (a dishonest two thirds of a committee, or an SP1 soundness bug) could drain a mediator in one transaction. Design: [`docs/decisions/2026-11-25-forgery-bound-design.md`](../decisions/2026-11-25-forgery-bound-design.md) (Option C of [`2026-11-22-outflow-cap-options.md`](../decisions/2026-11-22-outflow-cap-options.md)), asked for by the outside auditors on 2026-11-25 ("bound what a forgery can take"), no admin key.
- **What is built.** Two immutable constructor terms, `boundShareBps` (1 to 10,000) and `boundWindowSeconds` (at least 1); no setter, no token list. Per token and per fixed window (`block.timestamp / boundWindowSeconds`), a release pays at most an allowance: `boundShareBps` of the matured base, snapshotted at the first release of the window and rounded up. The base is `mediatorBalance` (native token), or `totalSupply` plus what was counted against the head entry and not yet minted (bridged copy), less every inflow (lock, or copy count) recorded in the current window or any of the 7 windows before, so an inflow counts only once it is 7 full windows old (amended 2026-12-04, HB-08, with one window; amended 2026-12-05 to 7, decision item 2: `K = 7`, the constant `BOUND_MATURITY_WINDOWS`, no setter). This base is never above the smallest base of the last 7 windows as the one-window rule measured it (proof in the design spec, "Amendment 2026-12-05"). The excess is never refused: it waits in a first-in-first-out queue per token, and a new release waits behind any queue (no overtaking). Anyone pays the queue with `releaseQueued(token, maxEntries)`. A plain release pays the part within the allowance at once and the rest in pieces; a release with a call moves nothing until the whole entry is counted, then moves the whole value once and calls back with exactly its callback gas. `mediatorBalance` keeps what the queue owes until it is paid. A refusal at payout ends the entry (`ReleaseFailed`, as 1.2). Handlers and `releaseQueued` share one release guard. The `IFlowLimiter` hook is removed. Parameters: 1,000 bps per 86,400 s (owner, 2026-12-04).
- **Share by age (2026-12-07).** A token's share follows its age from its first relay: uncapped for 30 days, 25% from day 30, 24% from day 90 falling one point every 30 days, 10% from day 510. `boundShareBps` is only a floor. Design: the amendment of 2026-12-07 in `docs/decisions/2026-11-25-forgery-bound-design.md`. Owner's decision: the amendment of 2026-12-07 in `docs/decisions/2026-12-04-forgery-bound-decision.md`.
- **Residuals (spec rule 9).**
  - Messages to targets other than the mediator get no bound. An application that trusts the bridge must add its own.
  - The first mint of a copy that holds nothing (no supply and nothing counted: its first mint ever, or after everything was burned, including supply that was still young) is not bounded: the window opens with that release's value. A forged first mint creates a token with no holders and no market, and what it can take on the native side is bounded there. A copy whose supply exists but is all younger than 7 full windows allows nothing until it matures; it does not reopen this rule.
  - Young inflow is gross, not net: an outflow does not take anything off the young buckets. A round trip (lock, mint, burn, release back) leaves the pool as it was but keeps its amount young for 8 windows after it left, so someone who cycles the whole allowance every window holds the base at `B / (1 + 7s)` to `B / (1 + 8s)`, about 59% to 56% of the pool at 10%, for the cost of gas. It throttles honest throughput; it never over-allows (`test_minBase_aRoundTripStaysYoungAndNeverRaisesTheAllowance`).
  - Saturation of a copy's bucket at `type(uint240).max` keeps the base at zero only while the copy's supply is below that, which holds while the native record on the other chain (a `uint240`) backs it. A forged first mint of an empty copy can pass it; that copy then allows more than the rule means while its bucket is young, but its supply is forged already and the native side stays bounded by its own pool.
  - The slow drain: a forgery still takes the share per window until users stop depositing; nothing can stop it (no admin). At 10% per window, about 48% remains after 7 windows (0.9^7).
  - No router tip for a queued delivery: `DeliveryRouter` takes its tip only inside its own `executeMessage`, and a queued entry is paid later by `releaseQueued`, so the recipient gets the whole value and the deliverer nothing. Relayers paid by that tip will likely skip messages that would queue; the user or anyone else can deliver them and call `releaseQueued`. The dapp can tell in advance with `allowanceRemaining(token)` and `queueLength(token)` / `queuedTotal(token)` (see 1.20).
  - A large honest holder can delay everyone behind them by bridging a large position, and can repeat it with their own capital. A delay, not a loss. Unlocking a fraction `f` of a native pool takes about `ln(1 - f) / ln(1 - s)` windows (at 10%: half 6.6, 90% 21.9, 99% 43.7); minting `A` against a copy supply `S` takes about `ln(1 + A/S) / ln(r)` windows, `r^8 = r^7 + s`, 1.0645 at 10% (doubling 11.1, a thousand times 110.5). Young parts of the base add 7 to 8 windows. (Corrected 2026-12-04: it said about 1 ÷ share windows.)
  - A deposit counts toward the base only once it is 7 full windows old (7 to 8 windows after it lands; 7 to 8 days at a day per window). A fresh native token releases nothing until its first deposits mature; a fresh copy mints its first release whole and then nothing until that supply matures. Delays, not losses: every inflow matures.
  - A token whose transfer to some recipient always looks like a lack of gas (`ReleaseOutOfGas`: it fails after using up the gas it got) now freezes the whole queue of that token, not one message: the head entry's payout reverts every time, and nothing behind it can overtake. Before the bound it held only its own message. It needs a misbehaving token (one that burns all its gas for a recipient), and only that token's queue is held.
  - Anyone can wrap `releaseQueued` in a bridge message that a relayer executes through `DeliveryRouter`, so a router entry completed during that delivery pays its sender's tip to the reward address. Harmless: the tip is the one that sender agreed to, capped by the sender's own limit, and the recipient still gets the rest.
  - Forged mints on the copy side compound: each counts toward the base once it is 7 full windows old, so a forger who keeps minting grows the copy's base by about `(1 + s)` per window, delayed by the maturity lag (`r` with `r^8 = r^7 + s`, 1.0645 at 10%). The forged copies are worth only what the native side pays for them, and the unlock on the native side stays bounded by its own pool and share.
  - Capital locked 7 full windows ahead still raises the take (narrowed 2026-12-05, decision item 2). Let `P_j` be the honest pool in window `j` and `X_j` the attacker's capital locked in window `j - 8` or earlier and still in the pool: a forgery takes at most `s × (P_j + X_j)` in window `j`, rounded up. Capital locked in windows `j - 7 .. j` adds nothing. So with `X ≥ P × (1 - s) / s` (9 × the pool at 10%) locked in window `L`, the windows `L + 1 .. L + 7` pay a forgery at most `s` of what is left of the honest pool each (at 10%: 52.2% of it in all, `1 - 0.9^7`), and window `L + 8` can take the rest (`test_minBase_capitalLockedAWindowAheadRaisesNoAllowanceForSevenWindows`). The capital sits in the pool, visible on chain, for a week at a day per window before it counts; no contract reacts to it, only users who see it. The attacker gets most of the capital back: their own copies on the other chain are the first claim on what the mediator still holds. (Before this amendment the capital counted one full window after the lock, and one forged release took the whole pool the next window.)
  - A token is unbounded for its first 30 days (the uncapped phase), and up to one window longer: windows follow the clock, and a window keeps the allowance of its first release, so the window in which the token turns 30 stays uncapped if it opened at age 29 (`test_schedule_theUncappedPeriodCanReachThirtyOneDays`). A forgery in that time can take the whole pool of that token on that side.
  - Dust starts the clock. Any relay sets a token's first relay, dust included. Someone can send dust to a copy that sits idle in its first 30 days, so the copy reaches its capped phase before real users arrive.
  - Clocks are per side. The native side counts from its first lock, and a copy counts from its first mint. A copy's clock lags by the first delivery's delay. Each side's cap is independent. A synchronized clock needs the source block time in the message: an interface change, with contract space. It is not built, and the owner has not asked for it.
  - The zero-supply first mint of a copy is still not bounded, as above. Its mint also starts the copy's age.
  - The slow drain follows the phase. A forgery takes the share of its phase each window: the whole pool before day 30, a quarter to day 90, then 24% falling one point every 30 days to 10% at day 510. Nothing stops it until users stop depositing.
  - The queue is paid by the runner. A queued delivery pays no router tip, so the recipient gets the whole value. The runner calls `releaseQueued` each window, and its gas counts as unpaid spend against its daily cap. This replaces the expectation above that relayers skip queued messages.
  - Fixed windows: two allowances can pass close together around a window boundary.
  - Gas: the bound adds storage writes to a release (measured on the branch, `TokenMediatorGas.t.sol`: an unlock that opens a token's first window 102,276 gas against 44,878 on `main`); the first delivery through the router measured 632,306 transaction gas before the refund against 618,330 on `main` (`BridgeWorld.t.sol`). The maturity rule (2026-12-04) adds one inflow word per lock and per copy count, and reads two on each new window (`--isolate`, cold storage: a later lock 78,662 → 84,278, a token's first lock 130,013 → 152,729, an unlock 145,212 → 150,027, a copy mint 104,962 → 117,656, a mint with a callback 232,678 → 245,372; the first router delivery 632,306 → 645,000). The frontends' gas figures were not changed. The 7-window maturity (2026-12-05) reads 8 inflow words on each new window instead of 2 (about 12,600 gas more for a window's first release, cold storage), and the first write to each of a token's 8 words is from zero (`--isolate`: an unlock 150,027 → 163,684, a copy mint 117,656 → 131,444, a mint with a callback 245,372 → 259,160; a plain delivery to a new recipient through the real bridge 492,933 → 523,483 receipt gas when it writes a word of the ring for the first time, 506,383 on a word written before; the first router delivery 576,900 → 607,538 receipt gas on a fresh word, 590,438 on a written one). The backend start figure (`deploy/gas-defaults.json`) is raised from 500,000 to 540,000 and the explorer default from 600,000 to 650,000, both above the fresh-word case (review of 2026-12-05).
- **Link.** [`docs/zk-bridge-comparison.md`](../zk-bridge-comparison.md) G-01; [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Supply-share flow limiter (removed)"; invariants D7 to D9.

### 1.4 No admin, no upgrade, no pause, no timelock
- **What.** Nobody can patch, pause or redirect a deployed route. A bug or an unsupported fork is answered by deploying a new route and moving users to it. The old route keeps paying what it can still prove.
- **Why accepted.** User decision. A timelock would stall the bridge at every fork, and every admin power is an attack surface.
- **Link.** [`README.md`](../../README.md); [`docs/sp1-version-policy.md`](../sp1-version-policy.md) "When an advisory hits a deployed route".

### 1.5 The interface cutover before a fork is advice only (HB-02, window 2)
- **What.** The fork schedule is not on chain. The interface stops offering a route 12 hours (at least three epochs) before the next scheduled fork of the source chain, until the light client on the destination chain has a finalized head past the fork's first slot (owner, 2026-11-10, with the seal-only gate: "the frontends pause sends 12 hours before every scheduled fork"; it was one hour before). A direct contract call in that window still succeeds: since the seal-only gate (1.23) the contracts check no fork on a send, so this pause is the only thing that stops a send in the hours before a fork. A fork of an allowed shape (plain depth 5 to 7, or the progressive form of Gloas) needs no cutover for safety since 2026-11-10: the gate admits it, and the bridge on the other chain proves its messages from the fork proof of each source state, with no fork slot in either contract (1.22). The interface still pauses for it, because it cannot tell an allowed shape from a new one before the fork.
- **Built (2026-11-10, not audited).** One decision, `decideForkCutover` of `@zkb/core` (`explorer/core/src/fork-cutover.ts`), from the source chain's beacon node (`/eth/v1/config/fork_schedule`, `/eth/v1/beacon/genesis`, `/eth/v1/config/spec`), the clock and the head of the destination light client (`explorer/data/src/fork-cutover-source.ts`, `fork-cutover-check.ts`). It is used by the dapp (the Bridge button is disabled with the numbers, a countdown shows from seven days before, and the send sequence refuses before the wallet), the terminal (the same refusal before signing, through the gate check) and the status service (the check `fork-cutover-<direction>`). Every fork on the schedule counts: the interface does not know which forks the light client program supports, so it pauses for each and resumes when the head has passed the fork. The Explore page shows per direction the next fork with its countdown and the head, and per chain the gate (mode, sealed) and the fork registry's `latestObserved()`; anyone may press "Seal the gate" when `seal` simulates without a revert (empty evidence in registry mode, else beacon evidence of a disallowed depth).
- **When the beacon node cannot be reached** (changed 2026-11-10; it was "allow with a warning") the decision uses the newest copy of the schedule: the one this program saved the last time a beacon node answered (`localStorage` in the dapp, `fork-schedules/` in the terminal's configuration directory, memory and a file next to the database in the status service), or the one bundled with the release (`explorer/core/src/bundled-fork-schedules.ts`, written at release time by `pnpm --filter @zkb/core run fork-schedules` from the public beacon node of each chain). It says which copy it used and when it was fetched. Only when no copy is at most 7 days old is the verdict `blocked`: the Bridge button is disabled ("sends wait for the fork schedule") and the terminal refuses before signing. The residual: a fork scheduled after the newest copy was fetched and less than 12 hours away while every beacon node is unreachable. Forks are announced weeks ahead, so a copy at most 7 days old holds them in practice; the bundled copy is fetched rather than taken from the light client's chain table (`lc-core/src/chain.rs`), because that table is fixed with the program keys and cannot hold the next fork.
- **Built 2026-11-11.** Posting a fork observation (`ForkRegistry.observe`) from the page: the backend serves its newest observation proof (`GET /fork-observations/:chainId/latest`), and Explore offers "Post the fork observation" when `observe` simulates and adds a newer slot to the registry. The backend posts the same proof itself (1.23).
- **Why accepted.** No contract can see a fork before it activates. The fork schedule is node configuration, not chain state, until the fork happens; putting it on chain ahead of time needs someone allowed to write it, which is an admin key (1.4). So without a key, a contract can react to a fork only after it activates and leaves evidence on chain (a beacon root on Ethereum, a fork registry observation on PulseChain). This is the one place where safety relies on the interface.
- **Options reviewed (2026-11-22).** An outside reviewer pointed out that fork safety partly lives in the interface. That is correct. [`docs/decisions/2026-11-22-fork-seal-options.md`](../decisions/2026-11-22-fork-seal-options.md) lists what can be done with no key: the `Enforcing` gate on Ethereum, a reward for sealing, a narrow refund for sends after an unsupported fork, or keeping this design. None of them closes the window before the fork; each acts on the window after activation (1.23). No decision yet.
- **Link.** [`docs/audit/hardened-findings.md`](hardened-findings.md) HB-02; [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Interface cutover (HB-02 window 2)".

### 1.6 Sends just before an unsupported fork are stranded
- **What.** A message needs a stored finalized anchor after it. Finality trails the head by about two epochs, so a message in roughly the last two or three epochs before an unsupported fork can never be delivered: about 13 to 19 minutes on Ethereum, 11 to 16 minutes on PulseChain. Before a fork of an allowed shape nothing strands: the light client keeps storing heads, and an anchor after the fork proves a source from before it, because the source carries the fork proof of its own state (1.22).
- **Why accepted.** The cure is refusing those sends (only the interface can, see 1.5: from 12 hours before the fork) or refunds (1.1, rejected). A direct caller who ignores the interface can still send in that window, and after the activation until the seal (1.23).
- **Link.** [`docs/audit/hardened-findings.md`](hardened-findings.md) HB-02, "Two windows lose funds".

### 1.7 Sync committee concentration on PulseChain
- **What.** About 18 withdrawal credentials hold 342 of 512 PulseChain sync committee seats (measured 2026-10-21), which is two thirds, the threshold a light-client update needs. A withdrawal credential is the address a validator's stake returns to, not a signing key: each credential stands for many validators, each with its own key. One operator may use many credentials, so the true number of parties is probably smaller. Sync committee signatures are not slashable.
- **Why accepted.** It is trust assumption 1. It is a property of PulseChain's validator set, so any light-client bridge to PulseChain inherits it. Proving the full validator set would not help much on PulseChain (19 credentials hold two thirds of all validators).
- **What it means together with 1.3.** If those parties sign a fake header, the mediator on the other chain can be drained (1.3). Nothing in the design can make them fewer than they are; what can be bounded is what a forgery takes, which is the question under review in 1.3.
- **What buying the stake would cost (measured 2026-12-17).** An outsider who buys PLS on the market instead of bribing the parties above needs about 60% of the stake, not one third:
  - A light-client update needs 342 of the 512 seats. Seats are drawn about every 22.75 hours in proportion to stake, so a stake share s gets about Binomial(512, s) seats. The chance to reach 342 seats in one period: 55% stake 3.6e-8; 58% 2.7e-5 (about 1% a year); 60% 8.9e-4 (about 29% a year); 62% 1.4e-2; 64% 0.10; two thirds 0.50. One third of the stake can only withhold seats and stall updates; it cannot forge one (about 1e-51 a period).
  - Active stake: 46,839 validators, 1,494.7 billion PLS (PulseChain beacon state at head, slot 11,373,948).
  - New validators add to the total, so a share s needs s/(1-s) of the current stake: 60% needs about 2,240 billion PLS; one third needs about 747 billion. Buying existing validators' stake needs s of it (60%: about 900 billion), if that stake can change hands at all (not verified).
  - Market supply: 7,778 billion wrapped PLS exist; one externally owned account holds 6,284 billion of it. Trading pools hold roughly 1,000 to 1,500 billion PLS (the next 45 contract holders hold about 930 billion). The price was about $0.0000047 per PLS (pool price; one listing site showed about 20% lower).
  - So: one third (747 billion) means draining about two thirds of all pool PLS, roughly $11 million at least if every pool could be reached directly; most pools pair PLS with other PulseChain tokens, so the real cost is higher. 60% (2,240 billion) is more than all pools hold and needs large holders to sell off market.
  - Entry takes time: 4 new validators per 320-second epoch, so 60% as new validators takes about 60 days and one third about 22 days, visible on chain throughout.
  - Sync committee signatures are not slashable, so a forging committee loses nothing for the forgery itself. The cheaper path is not the market but the concentrated holders above. Either way, the daily limit (1.3) caps what one forged update can release to the day's share of each token.
  - Not verified: circulating supply, centralized exchange depth, and real seat draws (the figures assume a draw in proportion to stake). Re-measure before mainnet; prices and stake move.
- **Link.** [`docs/zk-bridge-comparison.md`](../zk-bridge-comparison.md) "Measured on 2026-10-21"; G-06, G-07.

### 1.8 SP1 soundness and a single proof system (G-02)
- **What.** The verifier and program keys are immutable. A soundness bug in SP1 6.8 or in circuit v6.1.0 lets anyone prove false updates for the life of the route. The guest library is `sp1-zkvm` 6.8.0; advisory GHSA-p7v2-jjv3-8p8f affects the prover side in 6.0.0 to 6.8.0, and the prover pins 6.8.1.
- **Why accepted.** A second proof system was not adopted (cost and audit surface). A version policy is in place: check advisories before each deployment.
- **Link.** [`docs/sp1-version-policy.md`](../sp1-version-policy.md).

### 1.9 The gate judges shape, not version names (T18, the reorder-fork trade-off)
- **What.** The gate accepts any fork version whose state proof has an allowed shape (plain depth 5, 6, 7 or Gloas) with `genesis_validators_root` proven at that shape. A future fork that keeps the depth but moves `finalized_checkpoint` (field 20) or a committee field (22, 23) passes the gate. The light client could then read the wrong field.
- **Why accepted.** User decision D3/D4 (2026-10-27). A name list stops sends at every fork, including harmless ones, and the shape rule lets Gloas and PulseChain upgrades need no new route. The residual rests on assumption S6: plain forks only append fields.
- **Link.** [`docs/light-client-layout/test-plan.md`](../light-client-layout/test-plan.md) T18; [`docs/light-client-layout/decisions.md`](../light-client-layout/decisions.md) D3.

### 1.10 Plain depth 7 is accepted; depth 8 and beyond stall
- **What.** The programs accept a plain state of depth 7 (65 to 128 fields) because the genesis validators root branch pins the depth. A state of depth 8 or more, or a new progressive form, is refused: honest updates stop and the route needs a new deployment.
- **Why accepted.** Refusal is the safe failure. Depth 7 acceptance still rests on S6.
- **Link.** [`docs/light-client-layout/test-plan.md`](../light-client-layout/test-plan.md) T4, T5; [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Fork gate by shape (2026-10-27)".

### 1.11 Gate false positives and liveness costs
- **What.** In the detection modes (`DetectBeaconRoots`, `DetectBeaconRootsAndRegistry`, the deployed testnet gates of 2026-10-26) an execution-only upgrade on PulseChain can fire a canary (`TSTORE`, `MCOPY`, `BLOBBASEFEE`, `CLZ`, the BLS precompile, the beacon roots probe) and switch the gate to enforcing for good; sends then stop until a new route exists. On an `Enforcing` gate, a send fails when no beacon block exists yet in the current epoch, and the first sender of each epoch pays about 40,000 to 71,000 gas to confirm. The seal-only modes of 2026-11-10 (`SealOnly`, `SealOnlyWithRegistry`), which the launch uses, have neither cost: no canary runs, no epoch is confirmed, and every send pays one storage read (about 2,300 gas).
- **Why accepted.** Both fail closed. No funds move; sends stop. The seal-only modes remove both; their own gap is 1.23.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Execution canaries in the gate", "Gate evidence: confirm, then send".

### 1.12 A corrupt committee can seal a gate (G-08)
- **What.** The fork observation program accepts a committee signature over an attested header, not a finalized one. A dishonest two thirds can prove a fake disallowed shape and seal the PulseChain gate.
- **Why accepted.** A seal only stops sends. It moves no funds, and a dishonest two thirds can do worse anyway (assumption 1).
- **Link.** [`docs/zk-bridge-comparison.md`](../zk-bridge-comparison.md) G-08.

### 1.13 No staleness limit on the starting head (G-05)
- **What.** An update may fold forward from a head of any age. After months without updates, the old committee keys may carry no stake, which makes a bribe cheaper.
- **Why accepted.** A hard limit with no admin would strand messages for good when it fires. The operator should alert when the head is older than one period.
- **Link.** [`docs/zk-bridge-comparison.md`](../zk-bridge-comparison.md) G-05.

### 1.14 Chain splits (T19)
- **What.** On a contested fork with one genesis validators root, committee members can sign both sides without penalty. The light client follows the first valid update it receives.
- **Why accepted.** Inherent to every light client.
- **Link.** [`docs/light-client-layout/test-plan.md`](../light-client-layout/test-plan.md) T19.

### 1.15 The own-chain light client and registry freshness
- **What.** On PulseChain the registry checks freshness against a light client of PulseChain on PulseChain. If nobody updates it, old observations look fresh, and after 64 periods of lag one proof cannot catch up.
- **Why accepted.** Keeping it current is the operator's job (launch sequence step 5). A stale registry weakens fork detection; it cannot move funds.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Own-chain light client freshness", "Launch sequence".

### 1.16 The Sepolia Gloas boundary waits about two epochs
- **What.** The Sepolia Gloas fork starts exactly at sync committee period 1379. The transition update (pre-Gloas finalized header, Gloas signature) is refused with `SignatureInNextPeriodWithoutCrossing`. Later updates in that period apply.
- **Why accepted.** Reviewed 2026-10-27: a wait of about two epochs, not a stall. Every Ethereum mainnet fork has the same short gap.
- **Link.** The internal progress log (not published), checkpoint "review fixed, keys rebuilt, audit preparation".

### 1.17 Token behaviour the mediator does not support
- **What.** Rebasing and interest-bearing tokens are not supported: the record can exceed the balance and releases then fail for that token. A token with no `decimals()` gets a copy with 0 decimals. A fee-on-transfer token bridges the amount that arrived. Decimals above 255 are refused.
- **Why accepted.** Amounts are integers everywhere; decimals are display only. Each problem stays inside one token's record.
- **Link.** `src/hardened/mediator/TokenMediator.sol` header comment; [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "As built", bullet "Decimals".

### 1.18 The sender of a message is `msg.sender`
- **What.** A send through a multicall or any contract shows that contract as `messageSender()`. A token relay pulls tokens from that contract.
- **Why accepted.** This is an arbitrary message bus. Contract senders and recipients are allowed by design.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Gate evidence: confirm, then send", "A recipient may be a contract".

### 1.19 A message names a destination chain, not a destination bridge
- **What.** A second bridge on the same chain that trusts the same remote bridge can deliver the same message to its own targets.
- **Why accepted.** A target must trust exactly one bridge (`msg.sender == bridge`). The mediator does, and refuses a handler call from another bridge (`NotBridge`).
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "As built", "Names and shapes".

### 1.20 Delivery router: tips, hand-offs and the user call
- **What.** (a) A deliverer can raise a gas-based tip up to the sender's `limit` by supplying more gas; the tip always goes to the immutable `rewardAddress`, so its owner benefits. (b) Value the router cannot deliver goes to `failedDeliveryAddress`; if that token also refuses that address, the tokens stay in the router (`HandOffRefused`) until a later `sweep` succeeds. (c) The user call after a delivery runs from `routerCaller`, a contract that the router creates and that holds nothing (since 2026-11-18, third round; before, it ran from the router and could move stray router tokens that `sweep` sends to `failedDeliveryAddress`). The target sees `msg.sender == routerCaller`. Anything sent to `routerCaller` itself is not protected: any follow-up call can move it. (d) A callback that arrives while the router's reentrancy guard is held is handed off whole after its tip (`DeliveryFailed(Reentered)`). With `MessageBridge`, which refuses a message inside another (`MessageInProgress`), that is a pending message to the router executed by a token's own code during a `sweep` (`BridgeWorld.t.sol` `test_aMessageExecutedDuringASweepIsHandedOffAsReentered`): anyone can do it to any pending message to the router, and its value then goes to `failedDeliveryAddress` instead of the recipient. A bridge that nests messages also reaches it from a payout hook. The sweep case was found on 2026-11-18 and is accepted as it is (owner, 2026-11-18, third round: leave the sweep and `Reentered` behaviour unchanged): no value is stolen, and the recipient recovers it from the operator of `failedDeliveryAddress`. The alternative not taken: a `sweep` that refuses to run during a delivery but does not hold the guard itself would let such a message deliver to its recipient as a direct execution. (e) The router pays what the mediator reports, capped at its balance. Since 2026-11-25 (HB-07) the mediator reports what arrived at the router for a native token, not the named value, so a token with a cut on transfer delivers what arrived and no longer takes the shortfall from tokens other deliveries left in the router; `Delivered.amount` then shows the arrived amount while the mediator's `TokensBridged` shows the released value. A token that charges the sender more than it sends is not covered and stays outside the supported set (1.17). (e) With the forgery bound (1.3, live on the testnets): a delivery that queues pays no tip, because the router sees no starting gas when `releaseQueued` pays it; the recipient gets the whole value. A release with a call that queues leaves nothing in the router until it is complete, so `sweep` cannot take part of it (`TokenMediatorBound.t.sol` `test_withCall_aQueuedDeliveryThroughTheRouterLeavesNothingToSweep`). The mediator's release guard also refuses a message that a payout hook tries to execute during a release (`ReleaseInProgress`), so on a bridge that nests messages the router's `Reentered` hand-off is reached only through `sweep`.
- **Why accepted.** User decisions (2026-10-26 and 2026-10-27). Tips are voluntary and set by the sender. The router is optional.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Fees: a router that delivers a message and pays a tip from it", "The call after a delivery".

### 1.21 The verifier code hash differs from Succinct's deployed copy
- **What.** Our build of the vendored verifier has code hash `0xe5878a94...e84b`. Succinct's deployed verifier for the same circuit has `0xcceb864c...04dd`. The cause was not found.
- **Why accepted.** The deploy script pins whichever code hash the operator chooses. Deploying the vendored source needs no trust in a deployer account.
- **Link.** [`docs/sp1-version-policy.md`](../sp1-version-policy.md) "Code hash for `verifierCodeHash`".

### 1.22 The fork rule of a message comes from the proof of its source state
- **What.** Since 2026-11-10 the bridge holds no Gloas fork slot. Each `MessageProof` carries `sourceFork`, the proof of `fork.current_version` and `genesis_validators_root` under the state root of its source header, judged by `ForkShape.judge`, the rule of the gate (`src/hardened/BeaconLayoutLib.sol`, `requireBlockHash`). The progressive shape takes the bid rule, a plain shape the body layout, any other shape reverts `ForkShapeProofInvalid`. Block hash layout evidence carries the proof of its header's state, and a progressive state is refused (`GloasSlotRefused`). The gate and the verifier read one list, `ForkShape.allowedShapes` (`test/hardened/ForkRuleFromProof.t.sol`). Three residuals remain. (a) The proof is built from the post-state of each source block, which nodes prune. Reduced on 2026-11-10 (owner: "yes, and save fork proofs in the watcher too"): the backend saves the fork proof of every source block that carries a message once the block is final (`zk-bridge-prover fork-proof`, about 1 KB, `explorer/backend/src/archive/fork-proofs.ts`), the proof archive of the indexer keeps it for good and publishes it (`docs/proof-archive.md`), and the `evidence` command reads it back, after checking it against the source state root (`source.fork_proof_archive_urls`). The prover asks, in order: a state it holds, the compact multiproof route of Lodestar, the archive, and only then the whole state (about 3.6 MB on Sepolia, hundreds of MB on Ethereum mainnet). What is left: a message whose block no capture saw while a node kept its state (the backend was down past the nodes' state window, or the block is older than the capture) still needs a node that keeps old states; and on Ethereum mainnet the capture needs a beacon endpoint that serves the multiproof route, or it downloads a whole state per block. (b) The rule judges the state shape. A fork that keeps an allowed state shape but moves `execution_payload.block_hash` beyond the accepted body positions (body or payload deeper than 32 fields), or a later progressive fork that drops the bid field, passes the gate, and its messages cannot be proven (they fail closed): a new route is the answer (1.4, H-19). (c) About 20,000 gas more per delivery.
- **Why accepted.** Owner, 2026-11-10: "lets assume that we cannot know what the structure will be updated to nor when"; "telling PulseChain" must be a proof, never a trusted call (`docs/decisions/2026-11-10-mainnet-readiness.md`, A6). A fork slot fixed at deployment locked deposits after an unscheduled Gloas, and a slot of "never" let a proposer validate a body row under `graffiti` at a Gloas slot. The per-message proof needs no change to a guest program.
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Layer 2: message bridge", paragraph "Change (2026-11-10)"; `light-client/lc-message/src/ancestry.rs` `source_shape`.

### 1.23 A send between an unsupported fork's activation and the seal passes the gate (seal-only gate)
- **What.** Since 2026-11-10 the gates of a launch run in a seal-only mode (`SealOnly` on Ethereum, `SealOnlyWithRegistry` on PulseChain): `admit` reads only the seal, one storage read, the same for every send. Nothing on a send proves the fork. After a fork of a shape the route cannot read activates, sends keep passing until someone posts `seal`: on Ethereum a proof of the new state's shape under an EIP-4788 beacon root (possible from the fork's first block), on PulseChain `seal("")` after the fork registry has recorded an observation of the shape (which needs a proof of the observation program). The backend's `seal` module checks each gate once per epoch with the code of the dapp's "Seal the gate" button (`offerSeal` of `@zkb/data`) and sends the seal as soon as it simulates, so the gap on Ethereum is about one epoch plus inclusion. Such sends strand (1.6). The interface refuses sends from 12 hours before every scheduled fork (1.5), so only a direct caller who ignores it, or a fork that no beacon node announced, reaches the gap.
- **PulseChain (automatic since 2026-11-11).** The seal there needs a registry observation. The backend's `seal` module proves and posts it: once per epoch it compares the fork version the PulseChain beacon node runs now with the registry's newest observation, and when they differ it asks the GPU for a proof of the fork observation program (`zk-bridge-prover fork-observation`, the remote endpoints of the proving jobs), simulates and sends `observe`, and a recorded shape the gate does not allow wakes the seal at once. The gap on PulseChain is about one epoch to notice, the proof (a fold of one update per sync committee period since the registry's light client head, plus the observation; minutes on the GPU), and two transactions. Residuals: (a) nothing updates the registry's light client (a light client of PulseChain on PulseChain), so the fold grows by one update every 22.75 hours and stops working at 64 periods (about 60 days) behind; a long fold may also outrun the 330 s request limit of the serverless endpoint; (b) a fold step of a state the light-client program refuses is skipped by proving from fewer steps, which works only while the signing committee is one the remaining fold reaches; (c) the GPU budget of the direction is passed for a new fork version (logged), and a seed of an empty registry waits for it. Backend README, "Fork observations (PulseChain)".
- **Why accepted.** Owner, 2026-11-10: "i do not understand why wwe can't just enforce with the frontend. no proof writing on the deposit", then, on this design, "well, yes, the middle ground was always correct, and it also gave us our previous, first possible upgrade path right?". The per-epoch proof on sends cost every first sender of an epoch 40,000 to 70,000 gas and raced the epoch border; the seal-only gate costs every send about 2,300 gas. The seal retires the route (the upgrade path: seal, deploy a new route, frontends switch, the old route keeps paying what it can prove).
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Seal-only gate (2026-11-10)"; [`docs/decisions/2026-11-10-mainnet-readiness.md`](../decisions/2026-11-10-mainnet-readiness.md) A2.

### 1.24 A message to an address with no code completes as an empty call
- **What.** `MessageBridge.executeMessage` does not read the code of the executor (the target of the message). A call to an address with no code (an account with no delegation, an address where no contract exists yet, a precompile that returns nothing) succeeds in the EVM with nothing run, so the message is marked `Succeeded`, `AffirmationCompleted(..., true)` is emitted, and the message can never run again, even after a contract is deployed at that address. A token relay is not affected: the mediator is the target of its message and pays the receiver itself (an account receives the tokens). The bridge that this one mimics behaves the same.
- **Why accepted.** Owner, 2026-11-18, third round, verbatim: "well, the mistake is on the sender, not on us. if we did everything we were supposed to do and now there are new tokens at that new address then we are done" and "right, we do not need to deliver to a router. we can just deliver direct to an address and be done with it. the router is for sustaining the protocol and doing basic things like unwrapping". The target is the sender's choice; the bridge delivered what it was asked to deliver.
- **Link.** `src/hardened/MessageBridge.sol` `executeMessage` and `_callTarget` NatSpec; `MessageBridgeDelivery.t.sol` `test_revertUp_aTargetWithNoCodeCompletesAsAnEmptyCall`; [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Code review, 2026-11-18, third round".

## 2. Open items

### 2.1 The real Ethereum mainnet genesis validators root branch fixture is partly on file
- **Status.** Partly fixed on 2026-11-20.
- **What is there.** `light-client/tests/fixtures/ethereum/state_proofs.json` holds the genesis validators root branch of one real mainnet update (attested slot 15698818, `attested_state_finality_update.json`). Its attested state was fetched from an archive provider (one.valve.city) while its node still kept it, and `ethereum_real_attested_state.rs` runs the full check, branch included, with tamper cases.
- **What is left.** The attested states of the 2026-10-20 updates (slots 15476597, 15466561, 15474754). The provider's mainnet beacon node (Lighthouse) keeps states only from its finalized checkpoint onward, and `/eth/v2/debug/beacon/states/{slot}` answers 404 for them. `ethereum_state_proofs_are_on_file` and `every_golden_case_is_computed` stay ignored until a node that keeps old states serves them.
- **Link.** [`light-client/tests/fixtures/README.md`](../../light-client/tests/fixtures/README.md).

### 2.2 A real Groth16 proof of the current program keys
- **Status.** Fixed on 2026-11-20.
- **What is there.** `test/hardened/fixtures/sp1-proof-sepolia-update.json` is a real Groth16 proof of the current light-client key (`0x000854b9…`, equal to `light-client/program-keys.json` and to `programVKey()` of both deployed testnet light clients). The testnet GPU worker made it for Sepolia slot 11622912 → 11623200, and the light client on PulseChain testnet v4 accepted it on chain. The fixture also holds an input whose native run gives the proof's public values (a real Sepolia update with its genesis validators root branch), rebuilt by `prover/tests/backend_proof_fixture.rs`. The 13 tests of `prover/tests/remote_prover.rs` run again, and `test/hardened/SP1VerifierGroth16.t.sol` tests the current key.
- **Link.** Header of `prover/tests/remote_prover.rs`.

### 2.3 Groth16 proving is not reproduced in continuous integration
- **What.** Continuous integration runs the contract, light-client and explorer checks on every push, but not Groth16 proving. Real proofs were made by hand on a CPU server and on a rented GPU worker. The SP1 executor test (`prover/tests/sp1_execute.rs`, feature `sp1`) needs about 16 GB of memory.
- **What is left.** A reproducible proving job.
- **Link.** [`docs/server-prover.md`](../server-prover.md), [`docs/gpu-prover.md`](../gpu-prover.md).

### 2.4 Testnet runs the current contracts
- **Status.** Fixed on 2026-11-21. The bridge layer (`MessageBridge`, `TokenMediator`, `MediatorPayloads`, `TokenFactory`, `DeliveryRouter` with its `RouterCaller`, and the bridge's three libraries) was redeployed on Sepolia and PulseChain testnet v4 from `743ebb2e`, with the fixes of code review rounds 1 to 3, at the same addresses on both chains (deployer nonces 45 to 52; 16 transactions, all successful; the wiring checks of `script/testnet/redeploy-check.sh` pass on both chains). The light clients, gates, fork registry and verifiers stay (none names a bridge, mediator or router). The contracts of 2026-11-11 are retired in the record and keep working for anything left on them.
- **What is there.** End to end with real proofs: the backend proves light-client updates on a GPU worker every hour, a traffic bot sends tokens both ways, and a runner delivers them. The e2e harness is in `e2e/`.
- **Link.** [`deploy/deployments/sepolia-pls943.json`](../../deploy/deployments/sepolia-pls943.json), [`archive/dev-history-2026-12-07:docs/redeploy-2026-11-gas.md`](https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/docs/redeploy-2026-11-gas.md) "The layers of 2026-11-20".

### 2.5 Who pays for proving (H-15)
- **What.** Decided: a funded operator runs the prover and pays gas; the contracts take no proving fee. Delivery tips are voluntary. The operator server exists and is in this repository: `explorer/backend` schedules light-client updates and runs the prover on rented GPU workers, a publisher posts the updates, and the runner bot delivers messages and pays their gas (`deploy/app-server/`, `docs/bots.md`). On testnet the GPU cost was about $1.30 a day on 2026-11-20 (hourly updates in both directions).
- **What is left.** Funding for mainnet, and its budget limits (`archive/dev-history-2026-12-07:docs/superpowers/specs/2026-11-18-two-pairs-gas-and-proving-design.md`).
- **Link.** [`README.md`](../../README.md); [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Launch sequence".

### 2.6 The GPU worker image holds the current program keys
- **Status.** Fixed. The worker that proves on testnet made the proof in `test/hardened/fixtures/sp1-proof-sepolia-update.json`, which is a proof of the current light-client key (2.2).
- **Link.** [`docs/gpu-prover.md`](../gpu-prover.md), `deploy/runpod/endpoints.json`.

### 2.7 Real transaction bytes are on file
- **Status.** Fixed on 2026-11-20.
- **What is there.** Every real Ethereum and PulseChain block on file has its transaction bytes (`*_transactions.json`, from `eth_getRawTransactionByHash` at an archive provider, one.valve.city). `receipts_real.rs` rebuilds each `transactionsRoot` and refuses damaged proofs, and `pulsechain_real.rs` passes the transaction stage on the three real path blocks.
- **Limit.** The full message check on real data still stops at the source-state fork proof, because no state of those source blocks is on file.
- **Link.** [`light-client/tests/fixtures/README.md`](../../light-client/tests/fixtures/README.md) "Real data".

### 2.8 A real Ethereum historical-path check
- **Status.** Fixed on 2026-11-20.
- **What is there.** `light-client/tests/fixtures/ethereum/historical_paths.json` holds real Ethereum mainnet historical ancestry: anchor at slot 15698784 (Fulu), sources in eras 1910, 1913 and 1914 on both sides of an era edge, and the era formula checked for eras 1910 and 1913 to 1915 against the anchor's historical summaries. The tests are in `ethereum_historical_real.rs`. The PulseChain path was already confirmed (eras 0, 1325, 1326).
- **Link.** [`docs/hardened-build-contract.md`](../hardened-build-contract.md) "Ancestry: two paths".

### 2.9 Prover cannot build message evidence from Ethereum mainnet blocks
- **Status.** Fixed on 2026-10-28.
- **What was wrong.** The `evidence` command built a message proof from a PulseChain (Capella) or a Gloas source block only. `BlockView::parse_for_chain` (`prover/src/light_client.rs`) refused Deneb, Electra and Fulu by name. Ethereum mainnet runs Fulu, so no message from Ethereum mainnet could be delivered by this prover.
- **The fix.** `try_parse_signed_block_for_fork` in `lc-core` (`light-client/crates/lc-core/src/ssz_state.rs`) reads the Deneb body (12 fields, payload header of 17 fields) and the Electra and Fulu body (13 fields, with `execution_requests`, and the Electra sizes for attestations and attester slashings). It sits behind the `json` feature: the prover enables it and the two guest programs do not, so the program keys are unchanged. `BlockView::parse_for_chain` now accepts Capella, Deneb, Electra and Fulu and still refuses Gloas with the same message.
- **Evidence.** Real mainnet blocks, one per fork, in `prover/tests/fixtures/ethereum-mainnet-blocks/`: Deneb slot 10,000,000, Electra slot 12,000,000, Fulu slot 13,500,000. `prover/tests/mainnet_blocks.rs` checks that the parsed header root, body root and execution block hash equal the values that a beacon node reported, and that the block hash branch verifies. The fixture files record the source of each block.
- **Limit.** This is liveness only: the contracts check any evidence, so a wrong parser could cause a refusal, never a false message.
- **Link.** `prover/src/light_client.rs` (`BlockView::parse_for_chain`), `prover/src/beacon/http.rs` (`message_path`), `prover/src/evidence.rs`.

### 2.10 Mainnet deployment gas
- **What.** Contract sizes on main (2026-11-20): `MessageBridge` 9,370 bytes, `DeliveryRouter` 9,028, `TokenMediator` 8,570, `BeaconForkGate` 7,701, `TokenFactory` 7,272; the largest has 15,206 bytes of room under the 24,576-byte limit. The per-transaction gas cap (16,777,216 under EIP-7825) is the tighter limit on chains that charge Sepolia's repriced code (about 1,600 gas per byte), where creating `DeliveryRouter` with its `RouterCaller` took about 15.1 million gas (90% of the cap).
- **Measured for mainnet, 2026-11-25.** Ethereum mainnet charges 200 gas per byte of new code (`eth_estimateGas` of the mainnet node: 201.8 per byte with memory). The dry run of `DeployBridge.s.sol` on forks of both mainnets: the largest creation is `DeliveryRouter` at 2,132,573 gas on each chain (12.7% of the cap; the mainnet node estimates 2,150,665); all creations together, with the vendored verifier, 18,472,945 gas on Ethereum and 20,126,761 on PulseChain. `test/hardened/CreationGasCap.t.sol` still holds every creation under 90% of the cap at 1,600 gas per byte, for a later repricing. Closed by the measurement; rerun the estimates on the audited commit the week of the deployment.
- **Link.** `test/hardened/CreationGasCap.t.sol`, [`archive/dev-history-2026-12-07:docs/mainnet-dry-run-2026-11.md`](https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/docs/mainnet-dry-run-2026-11.md), [`archive/dev-history-2026-12-07:docs/redeploy-2026-11-gas.md`](https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/docs/redeploy-2026-11-gas.md).

### 2.11 Release housekeeping
- **Status.** Done. The repository is public at `github.com/zkbfi/zk-bridge` (2026-11-19) and licensed MIT (`LICENSE`, 2026-11-20; the source headers say MIT). The brand is zkb.fi. On 2026-11-19 the history was rewritten to remove the internal progress log; the rewritten commits carry no signatures, and commits since are signed.

### 2.12 `sweep` destination on mainnet
- **What.** `failedDeliveryAddress` is immutable and receives what `sweep` collects ("Read first"). On the testnets it is the deployer wallet.
- **What is left.** Owner decision for mainnet (for example a multisignature wallet), set in the deploy configuration.

### 2.13 No external audit yet
- **What.** No outside firm has audited the contracts, the light-client programs or the prover. The internal reviews and test campaigns are listed in section 3; they are not a substitute. The repository's first screen says not to put real funds in it.
- **What is left.** Choose a firm and agree the scope (this folder is the entry point). Mainnet waits for the audit and for the decisions under review in 1.3 and 1.5, since either may change the contracts in scope.

## 3. Earlier internal findings and their status

### 3.1 Revision 1 of proposal v0 (H-01 to H-23)

These were found in proposal v0 (`spec/`, [the specification](https://github.com/zkbfi/zk-bridge/tree/e25337322e0004fee8f033a993a3b3e052cc382c/spec)). Proposal v0 and its red team (the specification, its contracts, the attack tests, `harness/`, `checks/` and the reports) were removed from the tree on 2026-11-20. They live at commit `e25337322e0004fee8f033a993a3b3e052cc382c`, and every link in this section points there. The column "Hardened design" says how the rebuild handles each one.

| Id | What (in the proposal) | Hardened design | Link |
|---|---|---|---|
| H-01 | Unsigned `nextCommitteeRoot`; anyone installs a committee | Fixed: the next committee is proven from the attested state, and its hash is bound (HB-01) | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-02 | Fake deposit emitter | Fixed: the log emitter must be the remote bridge (`WrongEmitter`) | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-03 | Same-address token mapping across a forked chain | Fixed by design: copies live at a `CREATE2` address from the home chain and the native token; no mapping table | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-04 | ECDSA "committee" chosen by the deployer | Fixed: BLS aggregate verification of the real sync committee inside the SP1 program | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-05 | No circuit exists | Fixed: two guest programs, reproducible program keys | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-06 | Light clients wired to the wrong chain | Fixed: the deploy script checks each light client's root and clock against the other chain | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-07 | One block root per period | Fixed: every finalized head is stored; folds of up to 64 updates | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-08 | No finality | Fixed: only finalized headers, proven by the finality branch | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-09 | No liquidity model, no refund | Out of scope by user decision (see 1.1) | [red-team-revision-2.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md) |
| H-10 | Unchecked target chain | Fixed: the message names its destination chain (`WrongDestinationChain`); the send has no chain parameter | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-11 | Wrong verifier interface | Fixed: `verifyProof`, which reverts; tested against the real verifier | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-12 | Nonce collision | Fixed: a bridge nonce in the identifier | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-13 | Unsafe token handling | Fixed: `SafeERC20` and received-amount accounting | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-14 | One malformed signature fails the update | Not applicable: one aggregate signature with participation bits | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-15 | Update gas with no fee | One proof check per update (about 337,000 gas with the real verifier); funded operator (see 2.5) | [red-team-revision-2.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md) |
| H-16 | No source chain check | Fixed: `WrongSourceChain` in the bridge and in the mediator | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-17 | Deploy script cannot deploy | Not applicable: new deploy script with tests | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-18, H-20, H-22, H-23 | Front end, build and setup notes of the proposal | Not applicable to the rebuild | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-19 | Immutable contracts against hard forks | Addressed: layout from evidence, fork gate, registry, fork rule of each message from proof (2026-11-10), new routes; residuals in 1.5, 1.6, 1.9, 1.10, 1.22, 1.23 | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) |
| H-21 | Setup notes install an npm package that does not exist | Contained: never installed; the rebuild uses the Rust crate `sp1-sdk` only | [red-team.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team.md) "Containment" |

### 3.2 Revision 2 of proposal v0 ("proposal v0, revision 2") (R2-01 to R2-15)

| Id | What | Hardened design | Link |
|---|---|---|---|
| R2-01, R2-04, R2-11 | The proposal's vault and circuit do not compile | Not applicable | [red-team-revision-2.md](https://github.com/zkbfi/zk-bridge/blob/e25337322e0004fee8f033a993a3b3e052cc382c/docs/red-team-revision-2.md) |
| R2-02 | The circuit's event topic matches nothing | Fixed: topic tested against the OmniBridge event signature | same |
| R2-03 | The BLS check checks nothing | Fixed (as H-04) | same |
| R2-05 | Typed receipts cannot be decoded | Fixed: receipt types 0 to 4 | same |
| R2-06 | Only the first matching log can be proven | Fixed: the proof names the log index | same |
| R2-07 | Token registry ignores decimals | Fixed by design: copies take the decimals; amounts are integers; above 255 refused | same |
| R2-08 | No address prediction | Fixed: the deploy script predicts and reads back every address | same |
| R2-09 | No domain separation | Fixed: genesis validators root in the signing domain and in the public values | same |
| R2-10 | Built for Cancun | Fixed: `shanghai`, and a bytecode scan for `MCOPY` and `TSTORE` | same |
| R2-12 | Period not tied to the header | Fixed: periods come only from slots | same |
| R2-13 | Execution block hash not linked to the signed root | Fixed: execution branch under the body root, or the Gloas state anchor with an RLP hash check | same |
| R2-14 | No zero-address checks in constructors | Fixed: every constructor refuses zero values | same |
| R2-15 | Zero recipient accepted | Fixed: `InvalidReceiver` | same |

### 3.3 Findings in our own design (HB-01 to HB-07)

| Id | Severity | What | Status | Link |
|---|---|---|---|---|
| HB-01 | Critical | An unbound next committee could sign a forged head | Fixed (`628e30a`, `0aa1d0a`); `startNextSyncCommitteeHash` added for folds | [hardened-findings.md](hardened-findings.md) |
| HB-02 | High | Sends into a route that cannot follow a fork | Built, not audited: gate (seal-only modes since 2026-11-10), registry, interface pause 12 h before every fork, backend auto-seal. Residuals in 1.5, 1.6, 1.9, 1.23 | same |
| HB-03 | Critical | A block roots layout row could point at proposer-written votes | Fixed (`2119d5d`): own field position only | same |
| HB-04 | Critical | A block hash layout row could point at graffiti | Fixed (`2119d5d`) | same |
| HB-05 | High | A message in a receipt with more than 32 logs was stuck | Fixed (`2119d5d`): `ReceiptLogs` walker | same |
| HB-06 | Medium | Nothing named the destination | Fixed: the message names a destination chain; a target trusts one bridge (see 1.19) | same |
| HB-07 | Low | A fee-on-transfer delivery through the router was topped up from another sender's tokens in the router | Fixed (2026-11-25): a native release with a call reports what arrived to `onTokenBridged` (see 1.20 (e)) | same |

### 3.4 Comparison gaps (G-01 to G-08)

| Id | What | Status | Link |
|---|---|---|---|
| G-01 | No limit, delay or halt on a forged header | Rejected by user decision (1.3) | [zk-bridge-comparison.md](../zk-bridge-comparison.md) |
| G-02 | No answer to an SP1 soundness bug | Version policy adopted; second proof system not adopted (1.8) | same |
| G-03 | Deploy script did not check the verifier's code | Fixed: `verifierCodeHash` pinned per chain (`VerifierCodeHashMismatch`) | same |
| G-04 | No check against future slots | Fixed: `HeadInFuture` | same |
| G-05 | No staleness limit on the starting head | Not adopted; operator monitoring (1.13) | same |
| G-06 | Participation threshold | Kept at 342 of 512, the protocol value | same |
| G-07 | Full-consensus proving | Not now | same |
| G-08 | Observation uses an attested header | Accepted (1.12) | same |

### 3.5 Code reviews and test campaigns

| Date | What | Status | Link |
|---|---|---|---|
| 2026-10-21 | Seal with an old header that the beacon roots buffer still holds | Fixed (`f35432a`): `SealEvidenceTooOld` | [hardened-build-contract.md](../hardened-build-contract.md) "BeaconForkGate" |
| 2026-10-21 | Layout ranges could cover unvalidated slots of another position | Fixed (`0bbe2db`): `LayoutRangeConflict` | same, "Decision: source-chain forks" |
| 2026-10-21 | Asymmetric token tables paid the wrong token | Retired with the vault: copies are computed | same, "Destination token binding" |
| 2026-10-21 | Registry freshness read a light client nobody updated | Addressed: the own-chain light client is a route the operator updates (1.15) | same, "Own-chain light client freshness" |
| 2026-10-21 | Duplicated SSZ calldata and memory code | Kept: removing it costs about 1,500 gas per delivery | Internal progress log (not published) |
| 2026-10-25 | A hostile token could erase a nested lock in the mediator record | Fixed: write after the call; `test_aTokenThatRelaysDuringAReleaseAndThenRefusesKeepsTheNestedLock` | same, "As built", "Mediator" |
| 2026-10-26 | The delivery router could strand tokens (refused payout, router as recipient, odd data) | Fixed: hand-off to `failedDeliveryAddress`, no revert in the callback | same, "Fees: a router that delivers a message and pays a tip from it" |
| 2026-10-27 | OmniBridge gap audit: a token needing more than the release gas, a very long name, the native router stranding coins | Fixed: sender-set gas limit, deploy gas grows with name length, native router removed, decimals above 255 refused | same, "As built", "Mediator" |
| 2026-10-27 | Branch review: the observation could not report a disallowed shape, so the PulseChain gate could never seal on a real proof (medium) | Fixed (`34b37c5`): the observation proves plain depths 8 to 31 | [decisions.md](../light-client-layout/decisions.md) "D2 addendum" |
| 2026-10-27 | Branch review: the prover trusted stored genesis validators root branches (low) | Fixed (`a43339d`): checked, dropped and rebuilt when bad | Internal progress log (not published) |
| 2026-10-22 | Local attack run on two chains | No real-chain hole. Artefacts of the local setup only (public oracle key, an Anvil chain revert) | [local-attack-report.md](https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/docs/local-attack-report.md) |
