# Outflow cap: options for a bridge with no admin key

Date: 2026-11-22. Status: options for the owner to decide. Nothing is built.

## The owner's words

- An outside reviewer asked us to address: "no outflow cap (forged header → mediator can be emptied), Pulse sync-committee concentration, fork/seal safety that partly lives in the UI, and still no external audit."
- "write up the outflow cap options. remember, no admin key so even pre-empting by setting on a per token basis would have to happen during setup. not a great systsem"
- Earlier decision (2026-10-22): no flow limits (`docs/audit/known-issues.md` 1.3).

## The risk being bounded

A forged finalized header can drain a mediator in one transaction (known-issues 1.3). Two things can produce one:

1. Two thirds of a sync committee sign a fake header. On PulseChain about 18 withdrawal credentials held 342 of 512
   seats (measured 2026-10-21; re-measure before citing), and sync committee signatures are not slashable.
2. A soundness bug in the pinned SP1 verifier (G-02): then anyone can forge, forever.

A forged header lets the attacker prove any message from the source chain: release every locked native token, mint
any amount of bridged copies, and make any router call.

## Facts about today's code that constrain every option

- `TokenMediator` takes `flowLimiter` in its constructor; zero means none, and nothing can set one later
  (`src/hardened/mediator/TokenMediator.sol`). The limiter may detach itself (`detachFlowLimiter`), never be replaced.
- When the limiter refuses, the release fails and emits `ReleaseFailed`, and **a failed release is final**
  (known-issues 1.2). So a limiter that refuses strands an honest user's tokens for good. Any cap must queue the
  excess, not refuse it, which means mediator changes, not just a limiter contract.
- Tokens register on their first relay; anyone can bridge any ERC-20. The token set is not known at deploy time.
- No admin, no upgrade, no pause (known-issues 1.4). Whatever we pick is fixed at deployment for the life of that route.

## The central problem of a cap with no admin

In bridges that have caps (Wormhole's Governor and others), the cap buys time for **someone to act**: guardians pause
the bridge, then fix it. We have no one who can act. A cap alone only turns "drained in one transaction" into "drained
over N days", and honest users are held back by the same cap while it happens. A cap is worth its cost here only if
something without an admin key can stop the drain during the time it buys, or if slowing it down is valuable in itself
(people see it and stop depositing; holders of bridged copies see it before they trade).

## Option A: keep no cap (today)

- What: no change. Documented in known-issues 1.3.
- For: nothing to build or audit; no delay or queue for honest users.
- Against: the whole mediator balance is one forgery away. Reviewers will keep raising it.

## Option B: a fixed cap per token, set at deployment

- What: the removed `SupplyShareFlowLimiter` design (`docs/hardened-build-contract.md`, "Supply-share flow limiter"):
  a cap per token per 24 hours, with fixed numbers for listed tokens.
- Against, the owner's point: only tokens known at deployment get a sensible cap. A token that arrives later gets
  either no cap or a guessed default, and a default can't be written in token units (decimals and prices differ by
  orders of magnitude). Needs the queue change above. Doesn't stop the drain, only slows it.
- Verdict: not recommended.

## Option C: a relative cap with no token list

- What: one immutable rule for every token: each window (say 24 hours) a token may leave at most a fixed share (say
  10%) of what the mediator held of it at the start of the window. Natives: share of the mediator's recorded balance
  (`mediatorBalance`). Bridged copies: share of the copy's total supply minted by this mediator. Above the allowance,
  the release waits in a queue and anyone can pay it out once allowance refills.
- For: no per-token setup, so it covers tokens that arrive later. A forgery takes at most 10% a day; after a week
  about half is still there (0.9^7 ≈ 0.48).
- Against:
  - Still only slows the drain (see the central problem).
  - Honest users wait: a user who owns most of a small pool waits up to 10 days to get it all back. The window share
    trades safety against this wait.
  - Needs a queue in the mediator (a failed release is final today), with its own tests and audit.
  - Manipulation to check: deposits that inflate the start-of-window balance (they lock real tokens, so they don't
    profit, but the audit must confirm it), and the order of the queue (honest withdrawals behind forged ones).

## Option D: a delay plus a permissionless halt on conflicting proofs

- What (G-01's "consider"):
  - The bridge accepts a message only from an anchor header stored at least N minutes ago (say 60).
  - Anyone may submit a valid light-client proof for a slot or period the light client already stored. If it proves a
    different header root for that slot, or a different committee for that period, the light client marks itself
    inconsistent: it stores no more heads, and the bridge delivers only from anchors stored before the conflict.
  - Our backend watches every stored head against its own beacon node, and on a mismatch proves the real header and
    submits it (GPU cost only when it happens).
- For:
  - It **stops** a forgery instead of slowing it, with no admin: the proof that two headers conflict is the trigger.
  - It covers everything at once: native releases, copy mints, router calls. No per-token anything.
  - It also catches an SP1 soundness bug: an honest proof of the real header conflicts with the forged one.
- Against:
  - Every delivery waits N minutes more.
  - The halt is permanent for that route (no admin to restart it). Messages not yet anchored before the conflict are
    stuck: a loss, but smaller than a drain. The fix is the existing upgrade path: deploy a new route.
  - Gap: the conflict proof needs the real chain's header for that slot, signed by two thirds of the same committee.
    A dishonest two thirds can withhold their signatures on the real chain for the period. That is visible to
    everyone, but not provable on chain. On PulseChain, where the same few parties likely sit on later committees too,
    this weakens the halt.
  - Changes the light client (accept proofs for stored slots; today it refuses them) and the bridge (anchor age).
    Both are core contracts and need audit.

## Option E: a halt-only guardian

- What: an immutable key that can only halt (no moving funds), with a sunset date.
- Against: it is an admin key in practice (it can stop the bridge at will), which the no-admin rule excludes. Listed
  only so the decision is explicit.

## Recommendation

- **For mainnet: Option D.** It is the only option that stops a forgery without an admin key, and it needs no setup per
  token, which answers the owner's objection to caps.
- **Option C on top of D, optional:** it bounds the loss in D's gap (withheld signatures on PulseChain) to a share a
  day, at the cost of honest waits on big withdrawals. Decide after D's design shows how much of the PulseChain gap is
  left.
- **Not B, not E.**
- Either D or C needs its own spec, tests and audit scope, and testnet time before mainnet. Known-issues 1.3 should be
  updated with whatever is decided.

## Questions for the owner

1. Option D at all (delay plus halt), and if so, what delay N is acceptable for each delivery?
2. Option C as well, and what share per day (the wait for a large honest withdrawal is 1 ÷ share days)?
