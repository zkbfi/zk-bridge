# Queued release on a fork of Sepolia

This test proves, on a fork and before any live chain shows it, that the forgery bound queues a large release and pays
the queue in the next window. It also checks that the planner in `@zkb/data` agrees with the chain's views.

The test file is `explorer/data/test/queued-release-fork.test.ts`. It sends nothing to a live chain. Anvil forks the
Sepolia chain at its latest block, and the test changes only that fork. No private key is read: the test impersonates
the message bridge and the releasing account.

## Run it

```sh
cd explorer/data
PATH="$HOME/.foundry/bin:$PATH" pnpm test:fork
```

- Anvil is needed. The test looks for `$ANVIL_BIN`, then `~/.foundry/bin/anvil`. Without it, the test is skipped.
- The fork endpoint defaults to the public Sepolia endpoint. Set `ZKB_FORK_RPC_URL` to use another endpoint. The test
  checks that the endpoint reports Sepolia (chain 11155111) and skips otherwise.
- The test runs only when `ZKB_FORK_TEST=1` is set. `pnpm test:fork` sets it. Without the flag, the test is skipped
  and reaches no endpoint, so the normal `pnpm test` in `explorer/data` and CI never touch the network.
- With the flag set, the test is skipped, not failed, when no Anvil binary is found or the endpoint does not answer
  within eight seconds.
- A run takes about 15 seconds. It starts one Anvil process on a random local port and stops it at the end.

## What it checks

1. A first release of a new token pays in full, and `firstRelayAt` is the block time of that release.
2. After 31 days, the bound applies. `currentShareBps` is 2,500 (25 percent), and `allowanceRemaining` is 0.25 token of
   a one-token base. A release of one token pays 0.25 token now and queues 0.75 token. The planner (`planTransfer`),
   given the same views, predicts the same split. The queue then holds the planner's rest.
3. After one more day, the window's allowance is 0.25 token again. `releaseQueued` pays 0.25 token, the queue owes
   0.5 token, and the recipient holds 1.5 tokens.

## Choices and gaps

- A plain release pays the part within the allowance at once. Only the rest queues. The test asserts this. A release
  with a call moves nothing until all of it is counted (see `docs/decisions/2026-11-25-forgery-bound-design.md`).
- The test drives `releaseQueued` directly. It does not yet drive the runner's queued-release pass
  (`explorer/bots/src/runner/queued-release-sweep.ts`), because the bots package does not depend on `@zkb/data`.
- The bridge's sender and source state are set in its storage (slot 0 for the sender, slot 1 for the message ID). Both
  slots come from `forge inspect src/hardened/MessageBridge.sol:MessageBridge storage-layout`. A change to that layout
  breaks the test.
- The test uses a new token on each run, so the live token state does not matter.

## Check that it can fail

Change one expected value in the test (for example, the queued total after the first release, by one wei). The test
fails on that assertion. Restore the value and the test passes.
