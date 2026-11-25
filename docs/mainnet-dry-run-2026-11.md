# Mainnet dry run on forks, 2026-11-25

Internal. Covers items A4 and A5 of [`docs/superpowers/specs/2026-11-10-mainnet-readiness.md`](superpowers/specs/2026-11-10-mainnet-readiness.md),
Phase 3 step 1, and known issue 2.10. Nothing was sent to a real network: every transaction went to two local anvil forks.
No key from 1Password or the server was read; the testnet deployer was not used.

## What was run

1. **Fixed values of the mainnet configuration** (`script/mainnet/bridge.config.eth-pls.json`; every source in
   `script/mainnet/README.md`). Read from the beacon APIs `ethereum-beacon-api.publicnode.com`,
   `lodestar-mainnet.chainsafe.io`, `pulsechain-beacon-api.publicnode.com` (genesis, config/spec, fork_schedule) and the
   execution RPCs `ethereum-rpc.publicnode.com`, `rpc.pulsechain.com`, `pulsechain-rpc.publicnode.com` (chain ids,
   WETH and WPLS reads, the EIP-4788 contract). WPLS is `0xA1077a294dDE1B09bB078844df40758a5D0f9a27` ("Wrapped Pulse",
   WPLS, 18 decimals, deposit and withdraw in its code, total supply equal to its PLS balance on both PulseChain RPCs).
2. **Checkpoints.** `script/mainnet/checkpoint.sh` (new) runs `zk-bridge-prover checkpoint` against every configured
   beacon API for one finalized root and prints the checkpoint only when at least two independent hosts agree on the
   slot, the header root and both committee hashes. Two prover fixes were needed (`prover/src/checkpoint.rs`,
   `prover/src/light_client.rs`, test in `prover/tests/checkpoint.rs`):
   - both public Ethereum APIs refuse the debug state route (publicnode 501, chainsafe 403), so the next committee came
     out as unknown and the deploy script refuses a zero hash. The command now takes the next committee from the node's
     `light_client/updates` entry for the checkpoint's period, checks that its attested header is in that period and
     that the committee branch verifies against that header's state root. The attested header is not tied to the
     checkpoint by a signature check, so this value is only as good as the node; the two-source agreement covers that.
   - PulseChain's Prysm v2.3.0 serves the bootstrap with a bare header (no `beacon` wrapper); the command panicked on it
     ("expected a decimal string, got null"). Both forms are read now.
3. **Anvil forks.** Ethereum at block 26,493,670 (`--hardfork osaka --enable-tx-gas-limit`, so the EIP-7825 cap is
   enforced), PulseChain at block 28,149,109 (`--hardfork shanghai`). Deployer: anvil's default account 0
   (`0xf39F...2266`). On Ethereum mainnet that address carries an EIP-7702 delegation (code `0xef0100...`), so on the
   fork its code was cleared with `anvil_setCode` to behave like a fresh key; both forks gave it a balance with
   `anvil_setBalance`. Its real nonces were kept (11,715 on Ethereum, 641 on PulseChain).
4. **The vendored SP1 verifier** (`SP1VerifierGroth16.sol:SP1Verifier`, v6.1.0) created with `forge create` on each fork,
   because the script requires code at `verifier` with the pinned hash. `cast codehash` on both forks:
   `0xe5878a94678c40ab6b1bebc391f4d4c12f44bedb8291921b5c0f5a251ec6e84b`, equal to `verifierCodeHash`;
   `VERIFIER_HASH()` `0x4388a21c...e696`, `VERSION()` "v6.1.0".
5. **Dry-run configuration** `script/mainnet/dry-run/bridge.config.eth-pls.dry-run.json`: the mainnet file with only the
   deploy-time values replaced (deployer, fake router addresses `0x1111...1111` and `0x2222...2222`, the fork verifiers,
   nonces 11,716 and 642, checkpoints).
6. **`DeployBridge.s.sol` without `--broadcast`** against both forks (`FOUNDRY_RPC_ENDPOINTS` pointing `ethereum` and
   `pulsechain` at the local anvils): every environment check, the plan, both deployments and every read-back inside
   the simulation passed ("Script ran successfully").
7. **The same with `--broadcast --slow` to the local anvils**: "ONCHAIN EXECUTION COMPLETE & SUCCESSFUL", 10 creations on
   Ethereum and 12 on PulseChain, every receipt status 1, every address as predicted.
8. **Read-back after mining**: `script/mainnet/ReadBackBridge.s.sol` (new) runs `verifyDeployment` and `verifyRegistry`
   of the deploy script against the mined forks: "read-back passed on chain 1", "read-back passed on chain 369". Control:
   the same with one changed reward address in the configuration stops with
   `DeploymentMismatch("deliveryRouter.rewardAddress")`.
9. **Gas**: the receipt of each creation on the forks, and `eth_estimateGas` of the same creation code against the real
   Ethereum and PulseChain nodes (read-only; no transaction).

## Checkpoints used in the dry run

```
chain        slot         header root                                                         agreed by
Ethereum     15,733,536   0xd07c4f7833f22873da2b25d0becd15c64ea241df3036f732b31d1f0199c1da4f  ethereum-beacon-api.publicnode.com, lodestar-mainnet.chainsafe.io
PulseChain   11,184,096   0x1d3bdbadf602c0484f7fec74518b4119974a9af49786ec1dae5e2289e954a673  one source only: pulsechain-beacon-api.publicnode.com
```

The committee hashes are in the dry-run file. These values are for the dry run only: at deploy time they are fetched
again (known issue 1.13: the light client accepts a head of any age, so a stale checkpoint is not refused on chain).
`checkpoint.sh pulsechain` refuses today because only one public PulseChain beacon API answered:
`rpc-pulsechain.g4mm4.io` has no DNS record any more (checked against 1.1.1.1), `rpc.pulsechain.com/beacon-api`
answers 200 with an empty body, and valve.city's beacon routes answer 403 ("requires a non-public key").

## Gas per creation

Receipts on the forks; "share of cap" is receipt gas over 16,777,216 (EIP-7825).

Ethereum (chain 1):

```
#  creation                                        runtime bytes  receipt gas  share of cap  mainnet node eth_estimateGas
0  SP1Verifier (vendored, v6.1.0)                  6,697          1,501,325    8.9%          1,514,408
1  BeaconLightClient (tracks PulseChain)           3,497          917,359      5.5%          925,807
2  BeaconForkGate (SealOnly)                       7,701          1,809,078    10.8%         1,824,603
3  ReceiptProofLib                                 8,697          1,933,898    11.5%         1,950,414
4  OpeningProofLib                                 6,210          1,396,014    8.3%          1,408,261
5  BeaconLayoutLib                                 7,688          1,715,429    10.2%         1,730,211
6  MessageBridge                                   9,370          2,090,782    12.5%         2,108,543
7  MediatorPayloads                                6,160          1,385,582    8.3%          1,397,746
8  TokenFactory                                    7,272          1,630,946    9.7%          1,645,057
9  TokenMediator                                   8,570          1,959,959    11.7%         reverts (its constructor reads a contract that exists only on the fork)
10 DeliveryRouter                                  9,028          2,132,573    12.7%         2,150,665
```

PulseChain (chain 369):

```
#  creation                                        runtime bytes  receipt gas  share of cap  PulseChain node eth_estimateGas
0  SP1Verifier (vendored, v6.1.0)                  6,697          1,501,325    8.9%          1,801,590
1  BeaconLightClient (tracks Ethereum)             3,497          917,371      5.5%          1,100,845
2  BeaconLightClient (own chain, for the registry) 3,497          917,359      5.5%          1,100,830
3  ForkRegistry                                    3,094          733,530      4.4%          reverts (its constructor reads a contract that exists only on the fork)
4  BeaconForkGate (SealOnlyWithRegistry)           7,701          1,811,969    10.8%         reverts (its constructor reads a contract that exists only on the fork)
5  ReceiptProofLib                                 8,697          1,933,898    11.5%         2,320,677
6  OpeningProofLib                                 6,210          1,396,014    8.3%          1,675,216
7  BeaconLayoutLib                                 7,688          1,715,429    10.2%         2,058,514
8  MessageBridge                                   9,370          2,090,794    12.5%         2,508,952
9  MediatorPayloads                                6,160          1,385,582    8.3%          1,662,698
10 TokenFactory                                    7,272          1,630,922    9.7%          1,957,106
11 TokenMediator                                   8,570          1,959,995    11.7%         reverts (its constructor reads a contract that exists only on the fork)
12 DeliveryRouter                                  9,028          2,132,573    12.7%         2,559,087
```

Totals and fees:

```
Ethereum receipts, 11 creations (with the verifier)       18,472,945 gas
PulseChain receipts, 13 creations (with the verifier)     20,126,761 gas
largest creation on either chain                          DeliveryRouter 2,132,573 gas (12.7% of 16,777,216); real Ethereum node estimate 2,150,665
Ethereum block gas limit (block 26,493,726)               60,000,000
PulseChain block gas limit (block 28,149,175)             45,000,000
Ethereum base fee at 17:35 UTC                            437,310,678 wei (0.437 gwei)
Ethereum deployment at that base fee, no tip              18,472,945 x 0.437 gwei = 0.0081 ETH
PulseChain base fee at 17:35 UTC                          580,829,469,418,655 wei (580,829 gwei)
PulseChain deployment at that base fee, no tip            20,126,761 x 580,829 gwei = 11,690 PLS
```

## Code price on Ethereum mainnet today

`eth_estimateGas` of a creation whose init code returns N zero bytes (`PUSH2 N PUSH1 0 RETURN`):

```
node                          N = 0     N = 10,000   N = 20,000   gas per byte, 0 to 10,000
Ethereum mainnet node         53,861    2,071,693    4,089,085    201.8
Ethereum fork (anvil, osaka)  53,068    2,054,222    4,055,729    200.1
PulseChain node               63,681    2,465,066    4,866,874    240.1
PulseChain fork (anvil)       53,068    2,054,222    4,055,729    200.1
```

So mainnet charges the standard 200 gas per byte of new code (the rest is memory). Ethereum runs Fulu since epoch
411,392 and has no Gloas epoch scheduled, so the Sepolia repricing (about 1,580 to 1,600 per byte,
`docs/redeploy-2026-11-gas.md`) has not reached mainnet. Each creation needs 0.7 to 2.2 million gas, 4% to 13% of the
cap. `test/hardened/CreationGasCap.t.sol` keeps every creation under 90% of the cap at 1,600 gas per byte, so the
repriced case is covered too.

The PulseChain node's estimates are 1.20 times anvil's for the same code (63,681 / 53,068 = 1.1999 for the empty
creation; 2,559,087 / 2,132,573 = 1.2000 for the router). This looks like a fixed margin that the node adds to its
estimate; the cause was not checked. Even with it, the largest PulseChain creation is 2,559,087 gas.

## Not done, and why

- **Phase 3 step 2: a real light-client update posted to the forked light clients.** It needs a Groth16 proof of the
  light-client program from the GPU prover. This run had no GPU access, and did not try to reach RunPod or the app
  server. Without an update, `openDeposits` cannot run either (its opening proof needs a stored head with a block hash
  in the remote light client), so both forked bridges stay locked, as the read-back requires right after deployment.
- **A gate `confirm` on the Ethereum fork**: no longer applies. The gates are seal-only (known issue 1.23); `admit`
  reads only the seal.
- **The deployer's real nonces** (Phase 3 step 1 says "from the mainnet deployer and its real nonces"): there is no
  mainnet deployer yet (owner decision E1). The dry run used anvil's account 0 with its real nonces on both chains.
- **A message on the forks**: a fork's transactions are not in the real beacon chain, so no message evidence can be built
  for them (Phase 3 step 3).

## What is left before the deployment, and who decides

- **Owner decision E1**: the mainnet deployer (fresh key, used for nothing else). The config holds `OWNER_DECISION_E1`,
  which the script refuses.
- **Owner decision D12**: who holds the reward address and the failed-delivery address on each chain, and the return
  policy. The config holds `OWNER_DECISION_D12`.
- **A second PulseChain beacon API** for the checkpoint agreement (and for the services): a node of our own or a
  provider key with beacon access (readiness plan D11 covers the dapp RPCs, not this). Until then
  `checkpoint.sh pulsechain` refuses.
- **The light-client update on the forks** (Phase 3 step 2), with GPU access.
- **The audit** (D15) and the frozen commit: the dry run used this branch, not an audited commit. Rerun the dry run and
  the estimates on the audited commit the week of the deployment.

## Commands

```sh
# checkpoints (read-only)
script/mainnet/checkpoint.sh ethereum > eth.json
script/mainnet/checkpoint.sh pulsechain > pls.json      # refuses today: one source
script/mainnet/checkpoint.sh fill script/mainnet/bridge.config.eth-pls.json filled.json eth.json pls.json

# forks
anvil --fork-url <ethereum rpc> --port 18545 --hardfork osaka --enable-tx-gas-limit
anvil --fork-url <pulsechain rpc> --port 18546 --hardfork shanghai

# deploy and read back (local forks only)
export FOUNDRY_RPC_ENDPOINTS='{ethereum="http://127.0.0.1:18545",pulsechain="http://127.0.0.1:18546"}'
export BRIDGE_CONFIG=script/mainnet/dry-run/bridge.config.eth-pls.dry-run.json
forge script script/hardened/DeployBridge.s.sol --tc DeployBridge --private-key <anvil account 0> [--broadcast --slow]
forge script script/mainnet/ReadBackBridge.s.sol --tc ReadBackBridge --sig "readBack()"
```
