# Fork and seal safety without an admin key: options

Date: 2026-11-22. Status: options for the owner to review. Nothing is built.

## The owner's words

- The outside reviewer listed "fork/seal safety that partly lives in the UI".
- "regarding the fork/seal safety we can't do those things in the contracts without creating an admin key. if you have options for me to review i am happy to do so"
- 2026-11-10, choosing the seal-only gate: "i do not understand why wwe can't just enforce with the frontend. no proof writing on the deposit", then "well, yes, the middle ground was always correct, and it also gave us our previous, first possible upgrade path right?"
- 2026-10-22: no refunds (known-issues 1.1).

## Is the reviewer's point valid?

Yes. Since the seal-only gate (known-issues 1.23) the contracts check only the seal on a send. Two windows lose funds,
and only off-chain parts guard them:

| Window | What strands | What guards it today |
|---|---|---|
| The last 2 to 3 epochs before an unsupported fork (1.6) | Messages that no finalized anchor will ever follow | The interface's pause from 12 hours before every scheduled fork (1.5) |
| From the fork's activation until someone posts `seal` (1.23) | Messages from blocks of a shape the route cannot read | The backend's automatic seal: about one epoch on Ethereum, one epoch plus a GPU proof on PulseChain |

A caller who goes straight to the contract skips the interface. If our backend is down, the second window stays open
until someone else seals.

## Why "put the schedule in the contracts" needs a key

The contracts cannot see a fork coming: the fork schedule is node configuration, not chain state, until the fork
activates. Writing it on chain ahead of time needs someone allowed to write it, which is an admin key (known-issues
1.4). So without a key, a contract can react to a fork only once the fork has happened and left evidence on chain:
a beacon root (EIP-4788, Ethereum) or a fork registry observation (PulseChain). That limits the options to closing
the second window and making its losses whole. **None of them closes the first window; only the interface can.**

## Option 1: `Enforcing` gate mode on Ethereum

- What: deploy Ethereum's gate in `Enforcing` (already built and tested in `src/hardened/BeaconForkGate.sol`) instead
  of `SealOnly`. The gate checks the current fork's shape on chain, so a send after an unsupported fork activates is
  refused from the fork's first epoch, whether or not anyone seals.
- For: closes the second window on Ethereum with no new code and no key; it no longer depends on our backend.
- Against:
  - The cost you turned down on 2026-11-10: the first sender of each epoch pays about 40,000 to 71,000 gas to confirm
    the epoch, and a send fails when no beacon block exists yet in the current epoch (known-issues 1.11).
  - PulseChain gains nothing: its check needs a registry observation, which needs a proof, so it lags just as the seal does.
- Validity: sound, and the trade-off is already measured. It reverses a decision, so it's yours to make.

## Option 2: a reward for sealing

- What: the gate pays whoever posts the first valid `seal`, from a reserve it holds: a small fixed slice of each send's
  fee, set at deployment. The same could pay whoever posts the PulseChain fork observation.
- For: outside parties have a reason to run a sealer, so the second window no longer depends on our backend being up.
- Against:
  - New contract code (fee collection, payout, reserve accounting) and audit.
  - The reward must be worth a sealer's running costs. On PulseChain that includes a GPU proof, so it needs to be large.
  - Whatever sits in the reserve before a fork is a balance nobody can recover if no fork ever comes. With no admin it
    stays in the gate unless a fixed rule releases it.
- Validity: sound, but it only shortens the second window, it doesn't remove it. Worth it only if relying on our
  backend is the concern.

## Option 3: a narrow refund for sends after an unsupported fork

- What: once a gate is sealed, a send from a block whose beacon state has a shape outside the allowed set can be
  refunded on the source chain. The claim proves the shape of its own block's state, by the same evidence the seal uses.
- Why this doesn't break the reason for "no refunds": refunds were rejected because, without proof that the message
  can't be delivered, one deposit could be paid twice (1.1). Here the destination can't deliver it: the bridge judges
  every message by the fork proof of its source state, and any shape outside the immutable allowed list reverts
  `ForkShapeProofInvalid` (1.22). The list is fixed at deployment, so a later route can't deliver an old route's
  message either.
- For: the only option that makes the loss whole instead of shrinking the window.
- Against:
  - It reopens your "no refunds" decision, in narrow form.
  - It covers the second window only, not the first: messages before the fork have an allowed shape, and the source
    chain can't prove that no anchor will ever follow them.
  - It doesn't cover 1.22(b): a fork that keeps an allowed state shape but moves the block hash passes the gate and
    can't be sealed, so there's no refund trigger.
  - Evidence per claim: on Ethereum an EIP-4788 beacon root, which the beacon roots contract keeps for only about 27
    hours (a later claim needs a longer proof through historical summaries). On PulseChain the claim would rest on a
    registry observation, which proves a fork version from a slot onward; the claim must prove its block falls after
    the fork's first slot.
  - The heaviest audit of the four: the refund path must be shown to never pay a message the destination can still
    deliver.
- Validity: sound only under the invariant above. Before building, a spec must state that invariant and tests must try
  to break it.

## Option 4: keep today's design

- What: the interface's 12-hour pause plus the automatic seal, with both windows stated plainly (known-issues 1.5,
  1.6, 1.23).
- For: no new code or audit; costs every send about 2,300 gas.
- Against: the reviewer's point stays true. A direct caller, or a backend outage during a fork, can lose funds.

## Recommendation

- **Keep Option 4 as the base,** since nothing closes the first window except the interface anyway.
- **If one change is made, Option 3,** because it's the only one that makes losses whole. It needs its own spec and audit.
- **Option 1 only if gas per epoch is acceptable on Ethereum after all;** it's the cheapest to build (none).
- **Option 2 only if relying on our backend for the seal is the concern.**

## Questions for the owner

1. Option 3 (narrow refund) worth a spec, given it reopens "no refunds" in narrow form?
2. Option 1 on Ethereum: does the 40,000 to 71,000 gas per epoch still rule it out?
