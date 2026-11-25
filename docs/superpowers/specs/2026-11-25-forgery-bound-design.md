# Bound what a forgery can take: design

Date: 2026-11-25. Status: design, building on a branch. Not merged, not deployed. Parameters open for the owner.
Amended 2026-11-25 (rules 4, 6 and 9, and the "As built" section) after review found that rules 4 and 6 as first written would leave the early pieces of a queued release with a call in `DeliveryRouter`, where anyone can `sweep` them; the owner's coordinator approved the amendment.

## The words this rests on

External auditors, 2026-11-25, verbatim: "we are not asking you to add an admin key. we are asking you to bound what a forgery can take, get an autside audit and make sure nobody confuses the old proposal with the rebuild"

Owner, 2026-11-22, verbatim: "write up the outflow cap options. remember, no admin key so even pre-empting by setting on a per token basis would have to happen during setup. not a great systsem"

Owner, 2026-11-10 (mainnet readiness D2), verbatim: "no, no caps in the uis. otherwise you are just shackling the user"

Earlier decision (2026-10-22, known-issues 1.3): no flow limits. The auditors' request reopens it. This design is Option C of `docs/superpowers/specs/2026-11-22-outflow-cap-options.md`.

## Why Option C and not only D

A false release can come from five places: a dishonest committee, an SP1 verifier bug, a bug in our proof programs, a bug in the message evidence, or a bug in the mediator. Option D (anchor delay plus a halt on conflicting light-client updates) catches the first three only, and has a gap when a dishonest committee withholds signatures. A bound on releases limits every path that ends in a release, whatever caused it. That is what the auditors asked for. D can still be added later.

## Rules

1. **One immutable rule, no token list.** The constructor takes `boundShareBps` (share of a token's holding that may leave per window, in basis points) and `boundWindowSeconds`. Both immutable. No admin, no setter. Proposed starting values for review: 1,000 bps (10%) per 86,400 s. Owner decides.
2. **Native tokens (unlock).** Per token, the allowance of a window is `boundShareBps` of `mediatorBalance(token)` read at the first release of that window (a snapshot). Deposits during the window do not raise the allowance of that window.
3. **Bridged copies (mint).** Per copy, the allowance of a window is `boundShareBps` of the copy's `totalSupply` at the first mint of the window. A copy whose supply is zero at that moment (its first mint ever, or after everything was burned) may mint the whole of that first release; record this residual in known-issues. Reason: a forged first mint creates a token with no holders and no market; a copy that already trades is bounded.
4. **Above the allowance, queue, never refuse.** A refused release is final (known-issues 1.2), so the excess of a release goes into a first-in-first-out queue per token. For a plain release (`handleNativeTokens`, `handleBridgedTokens`, `deployAndHandleBridgedTokens`) the part within the allowance is paid at once. For a release with a call, nothing moves until the whole entry fits (rule 6). Event `ReleaseQueued(token, recipient, value, messageId, queueIndex)`. (Amended: the first text paid the part within the allowance at once for every release.)
5. **Anyone pays the queue.** `releaseQueued(token, maxEntries)` is permissionless. It pays the head of the queue from the current window's allowance, partially if needed (an entry larger than one window's allowance is paid over several windows), and emits `QueuedReleasePaid(token, recipient, value, messageId, remaining)`. New releases in a window go behind any queued entries of that token (no overtaking), so an honest user queued earlier is paid before a later release, forged or not.
6. **Releases with a call** (`handle*AndCall`, including any whose recipient is a contract that expects a callback, such as `DeliveryRouter`): when the release queues, the allowance is counted against the queued entry window by window, but the tokens stay in the mediator (a copy is not minted) until the entry is complete. Then the whole amount is transferred or minted and the callback runs once, in the payer's transaction, with exactly the callback gas the sender stated (`ExactGasCall`). A payer must supply enough gas; too little reverts the payout (gas reverts up, as everywhere else). A callback that reverts is handled as it is today when paid at once. Plain releases keep paying in pieces. (Amended: the first text transferred the pieces at once and ran the callback at the end, which leaves pieces in `DeliveryRouter` between windows, where anyone can `sweep` them to `failedDeliveryAddress`; the router's safety argument rests on it holding nothing between deliveries.)
7. **Refusals are unchanged.** A token that refuses the transfer at payout emits `ReleaseFailed` and the entry is final, exactly as today.
8. **The external `IFlowLimiter` hook is removed.** The bound is built into the mediator; one mechanism, no attach or detach.
9. **Not bounded, documented as residuals:** messages to targets other than the mediator (third-party apps that trust the bridge get no bound from this; they must add their own), the first mint of a zero-supply copy (rule 3), and the slow drain itself: a forgery still takes `share` per window until users stop depositing (with no admin, nothing stops it; after 7 windows at 10%, about 48% remains). (Amended, added:) Two more residuals: a queued delivery through `DeliveryRouter` pays no tip, because the router takes a tip only inside its own `executeMessage` and a queued entry is paid later by `releaseQueued`; relayers paid by that tip will likely skip messages that would queue, and the user or anyone else can deliver them and call `releaseQueued`. And a large honest holder can delay everyone behind them by up to about 1 ÷ share windows, by bridging back a large position: nothing overtakes the queue. That is a delay, not a loss, and anyone can repeat it with their own capital.

## Questions for the owner

1. The share and the window. The wait for an honest user who owns all of a pool is about 1 ÷ share windows (10 days at 10% a day).
2. Whether to show queued releases in the dapp and the explorer (recommended: yes, with the expected payout time; it is the signal that something is wrong when a big forged release queues).

## Test plan (test-first)

- Unit: allowance snapshot, partial payout, FIFO order, no overtaking, zero-supply first mint, window rollover, rounding at small balances (an allowance that rounds to zero must still let a balance below 1/share leave over time; decide and test), queued AndCall with exact gas, refusal at payout.
- The forged-message mutants (`test/hardened/ForgedMessageMutants.t.sol`, B1 to B3): with the bound, a full drain becomes at most `share` in the first window; assert the attacker's take.
- Invariants (`test/hardened/invariant/`): paid per token per window ≤ allowance; sum of queue ≤ mediatorBalance; no entry paid twice.
- Gas: `CreationGasCap.t.sol` still passes; measure release gas with and without the bound.
- Docs: known-issues 1.3 rewritten; invariants.md entries added; audit README scope updated.
