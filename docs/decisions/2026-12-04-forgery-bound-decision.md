# Forgery bound: decision record

Date: 2026-12-04. Status: **decided.** Owner, 2026-12-04: "go with 1 through 4, commit and push". Items 1 and 3 are in force (mainnet config set to 1000 / 86400); item 2 is built on a branch (2026-12-05, not merged, not audited; design spec "Amendment 2026-12-05"); item 4 is to be built.
Code: built and merged into local `main` (`e3b2217e`, review fixes HB-08), not pushed, not audited, not deployed.

## The words this rests on

- Outside auditors, 2026-11-25: "we are not asking you to add an admin key. we are asking you to bound what a forgery can take, get an autside audit and make sure nobody confuses the old proposal with the rebuild"
- Owner, 2026-11-22: "write up the outflow cap options. remember, no admin key so even pre-empting by setting on a per token basis would have to happen during setup. not a great systsem"
- Owner, 2026-11-10 (mainnet readiness D2): "no, no caps in the uis. otherwise you are just shackling the user"
- Owner, 2026-12-04: "regarding the cap, what kind of limit / limiter would you recommend? i don't like any of them. all of them require admin keys as far as i can tell"
- Owner, 2026-12-04: "yes, write up a decision"
- Owner, 2026-12-04: "go with 1 through 4, commit and push", then "and deploy what you can"

## Does the bound need an admin key?

No. Option C, as built, has:

- **two numbers, fixed in the constructor:** the share per window and the window length. No setter, no owner, no pause. Nobody can change them, lift them, skip the queue or cancel an entry.
- **the same rule for every token, with no token list.** The limit is a share of what the mediator holds of that token, so decimals and prices do not matter. A token that first arrives a year after deployment is bounded the same way, with no setup. This is the difference from the per-token caps the owner rejected on 2026-11-22: those need a number in token units for each token, chosen at setup.
- **a queue anyone can pay:** `releaseQueued(token, maxEntries)` is permissionless.

Options B (fixed per-token caps) and E (a halt-only guardian) are the ones that need setup per token or a key. Both stay rejected.

## Why bound at all

The forged-message tests (`test/hardened/ForgedMessage.t.sol`, light-client forgery tests, router and accounting attack tests) found no way to forge a release. A bound is insurance against what nobody has found yet, from five sources:

- a dishonest PulseChain committee: 2/3 of validators trace to about 11 operators (2026-11-22 trace);
- an SP1 verifier bug;
- a bug in our proof programs;
- a bug in the message evidence;
- a bug in the mediator.

Without the bound, any one of them empties a mediator in one transaction. With it, the attacker takes one share per window, and users see it happen.

## Decision

1. **Keep Option C as built, with 10% per 24 hours** (`boundShareBps = 1000`, `boundWindowSeconds = 86400`) on both chains.
   - What it costs honest users: unlocking half of a pool takes about 7 days, 90% about 22 days. A pool's normal traffic, which is small next to the pool, is not delayed.
   - A forgery takes at most about 10% of a token's pool per day. After a week about 48% is still there.
2. **Close the capital residual with "smallest matured base over the last 7 windows"** (new code, needs a spec amendment, tests and the audit).
   - The residual today (known-issues 1.3): an attacker who locks capital `X` one window before a forged release takes `10% × (P + X)` of an honest pool `P`. With `X` about 9 × `P`, they take the whole pool in one day.
   - With the minimum over 7 windows, the attacker's capital has to sit in the pool, visible to everyone, for a week before it raises any allowance.
   - Not a rate cap on the base: a rate cap needs a starting value in token units for a fresh token, which brings back the per-token setup problem. The minimum over windows needs none; a fresh token simply waits 7 windows.
   - Cost: a new deposit counts toward the base after 7 to 8 days instead of 1 to 2. Established pools are not affected.
3. **Accept the queued router delivery without a tip.** The router takes its tip only inside its own delivery, so a relayer will likely skip a message that queues. The user or anyone else can deliver it and call `releaseQueued`. Documented in known-issues 1.3.
4. **Show queued releases in the dapp and the explorer,** with the expected payout time.
   - This is information, not a cap in the interface: it limits nothing (owner's D2 stands).
   - It is also the alarm: a large forged release shows up as a large queue entry.

Withdrawn: the 2026-11-23 suggestion of a deposit limit in the interface. It conflicts with the owner's D2 ("no caps in the uis").

Not now: Option D (anchor delay plus a halt on conflicting light-client updates). C bounds every path that ends in a release. D stops only the header-forging paths, and changes the light client. Revisit for a later route if the PulseChain committee stays concentrated.

## What the bound does not cover (stays in known-issues 1.3)

- Messages to contracts other than the mediator. Apps that trust the bridge need their own bound.
- The first mint of a copy that holds nothing. That forges a token with no holders and no market.
- The slow drain itself: with no admin, nothing stops a forgery that repeats every window. Users who see the queue stop depositing.

## Next steps

1. Spec amendment for item 2 (minimum matured base over K windows, K = 7), with tests written first, including the capital attack test from the HB-08 review now failing to drain the pool.
2. Put 1000 / 86400 in `config/mainnet` (now `OWNER_DECISION_BOUND_SHARE`, `OWNER_DECISION_BOUND_WINDOW`).
3. Dapp and explorer: show the queue.
4. Push `main`, redeploy the testnet route with the bound, and run it for at least two weeks before the audit freeze.
5. Known-issues 1.3: status line updated, residual list updated after item 2.

## Amendment 2026-12-07: per-token schedule

Recorded 2026-12-07. The schedule is built in commit `f9e5709e` (design: [`2026-11-25-forgery-bound-design.md`](2026-11-25-forgery-bound-design.md), "Amendment 2026-12-07: per-token schedule"). Not audited, not deployed.

### The owner's words

Owner, 2026-12-07, verbatim:

- "the reason i do not like this solution is because one could poison a particular token by only allowing it to grow at 10%"
- "perhaps caps should only be applied a week or 2 after launch? and then a higher cap later? so, for each token, it starts out uncapped, after a week, it reduces down to 25% changes, after a month, 10%?"
- "and i prefer something like capping that amount in a day. not a week"
- "zero cap for the first 30 days. then 30-90d is 25% cap, then after that, a reduction of 5% every 90d until 10% is reached"
- "or, maybe even better, reduce it by 1% every 30d"
- "go with option 2, have the runner do it"
- "we will have to write a helper then, for anyone who wishes to bridge a single large bridge (help them break it up over time)"
- "yes build the planner, cap both sides"

Asked whether small transfers may use a reserved lane, the owner answered: "No, keep strict line order"

Asked whether a timestamp must travel in the message so that both clocks start together, the owner wrote: "i think because it is timestamp based, that it also requires that we have the timestamp somewhere either in the derived data or in the message itself? that way we can start the timer at the same point?"

### Decisions

1. **Schedule by age.** Uncapped for the first 30 days. 25% from day 30 to day 89. From day 90, 24%, falling one point every 30 days to 10% at day 510. The reading of the steps is in the design file. The owner has not confirmed the reading.
2. **The runner pays the queue.** The runner calls `releaseQueued` for each token with a waiting queue, once each window, so that no user has to press a button. This is option 2 of the owner's choice above. Its gas counts as unpaid spend against the daily cap (`docs/bots.md`).
3. **The planner.** The bridge screen offers two choices: send the whole amount at once, or split it over time. The planner never blocks a send. It serves anyone who bridges a large amount.
4. **Cap both sides.** Unlocks on the native side and mints of copies both follow the schedule.
5. **Strict line order.** No reserved lane for small transfers. A new release queues behind any queue that waits.
6. **Separate clocks.** Each side counts age from its own first relay. The copy side's clock lags by the first delivery's delay. A synchronized clock is possible: take the source block time from the header that the bridge already checks, and cap it at the destination's time. That option costs an interface change and contract space. Recommendation: keep separate clocks. The owner has not asked to change this.
