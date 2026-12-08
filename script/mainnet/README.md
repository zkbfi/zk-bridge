# Mainnet bridge configuration: Ethereum (1) and PulseChain (369)

`bridge.config.eth-pls.json` is the configuration of `script/hardened/DeployBridge.s.sol` for the pair `eth-pls`
(`explorer/data/src/pairs.ts`). Chain A is Ethereum mainnet, chain B is PulseChain mainnet. This page says where each
value comes from. The dry run of 2026-11-25 is in [`archive/dev-history-2026-12-07:docs/mainnet-dry-run-2026-11.md`](https://github.com/zkbfi/zk-bridge/blob/archive/dev-history-2026-12-07/docs/mainnet-dry-run-2026-11.md).

The script refuses the file as it is: `deployer` is `OWNER_DECISION_E1` and the router addresses are
`OWNER_DECISION_D12`, which the script treats as placeholders (`PlaceholderValue`, like `REPLACE...`). The tests
`test_mainnetConfigurationIsRefusedUntilTheOwnerDecides` and `test_mainnetConfigurationFixedValuesPassEveryConfigurationCheck`
(`test/hardened/DeployBridge.t.sol`) read this file: the first shows it is refused, the second fills only the deploy-time
values and shows that every fixed value passes the script's checks (clocks, roots, Capella eras, program keys).

## Values that wait for the owner

```
deployer                                   OWNER_DECISION_E1   a fresh mainnet deployer key, used for nothing else (readiness plan E1)
chainA/chainB deliveryRouter.rewardAddress          OWNER_DECISION_D12  who holds it (readiness plan D12)
chainA/chainB deliveryRouter.failedDeliveryAddress  OWNER_DECISION_D12  who holds it, and the return policy (D12)
chainA/chainB boundShareBps               1000 (decided 2026-12-04)     the forgery bound: share per window in basis points (2026-12-04-forgery-bound-decision.md)
chainA/chainB boundWindowSeconds          86400 (decided 2026-12-04)    the forgery bound: window in seconds
```

Never the testnet deployer `0xF71c...5eAc` or the testnet reward address `0xE73c...2DB4`.

## Values filled at deploy time

```
chainA.verifier, chainB.verifier            the vendored SP1 verifier, created by the deployer on each chain first
chainA.deployerNonce, chainB.deployerNonce  the deployer's nonce on each chain after that creation (cast nonce)
checkpoint fields (initialSlot, initialHeaderRoot, initialSyncCommitteeHash, initialNextSyncCommitteeHash) of
  chainA.lightClient  (PulseChain, tracked on Ethereum)
  chainB.lightClient  (Ethereum, tracked on PulseChain)
  chainB.observation  (PulseChain, tracked on PulseChain by the fork registry's light client)
```

The verifier: `forge create src/hardened/vendor/sp1-contracts/v6.1.0/SP1VerifierGroth16.sol:SP1Verifier` from the
deployer, then `cast codehash <address>` must print the pinned `verifierCodeHash` (known issue 1.21: we deploy the
vendored source; Succinct's deployed copy has another code hash).

The checkpoints: `script/mainnet/checkpoint.sh ethereum` and `script/mainnet/checkpoint.sh pulsechain`, then
`script/mainnet/checkpoint.sh fill bridge.config.eth-pls.json <out> <ethereum.json> <pulsechain.json>`. The script
asks every configured beacon API for the same finalized root (the lowest finalized slot among them) through
`zk-bridge-prover checkpoint` and refuses unless at least two independent ones (different hosts) agree on the slot, the
header root and both committee hashes. Fetch them just before the deployment: the light client starts from that head,
and nothing limits its age (known issue 1.13): an old checkpoint is accepted, and the first light-client update must
then fold forward from it.

Beacon APIs, 2026-11-25. Ethereum: `ethereum-beacon-api.publicnode.com` and `lodestar-mainnet.chainsafe.io` answer
the bootstrap and `light_client/updates` routes and refuse the debug state route (501 and 403); the prover takes the
next committee from the update of the checkpoint's period. PulseChain: only `pulsechain-beacon-api.publicnode.com`
answered (Prysm v2.3.0; bootstrap with bare headers, updates served, debug state 501). `rpc-pulsechain.g4mm4.io` no
longer resolves (no DNS record at 1.1.1.1), `rpc.pulsechain.com/beacon-api` answers 200 with an empty body, and
valve.city's beacon routes answer 403 to the public key. **So `checkpoint.sh pulsechain` refuses today: a second
independent PulseChain beacon API is needed before mainnet** (for example a node of our own, or a valve.city key with
beacon access). Set `PULSECHAIN_BEACON_URLS` (and `ETHEREUM_BEACON_URLS`) to space-separated URLs; a URL may carry a
key, which the script never prints.

## Fixed values and their sources

All reads on 2026-11-25 unless a date says otherwise.

```
key                                    value                                                               source
chainA.chainId                         1                                                                   eth_chainId of ethereum-rpc.publicnode.com; DEPOSIT_CHAIN_ID of /eth/v1/config/spec
chainB.chainId                         369                                                                 eth_chainId of rpc.pulsechain.com; DEPOSIT_CHAIN_ID of the PulseChain spec
chainA.remoteChainName                 PulseChain                                                          script/hardened/bridge.config.example.json (the example name)
chainB.remoteChainName                 Ethereum                                                            same
rpcAlias                               ethereum, pulsechain                                                names for FOUNDRY_RPC_ENDPOINTS; never a URL with a key in the file
verifierCodeHash (both)                0xe5878a94678c40ab6b1bebc391f4d4c12f44bedb8291921b5c0f5a251ec6e84b  docs/sp1-version-policy.md "Code hash for verifierCodeHash"; cast codehash of the verifier the dry run created on both forks
depositCutoffTimestamp (both)          0                                                                   no cutoff: readiness plan D2 ("no to the trial route")
chainA.wrappedNative (WETH)            0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2                          given by the owner; on chain: name "Wrapped Ether", symbol WETH, 18 decimals, 3,124 bytes of code with deposit() and withdraw(uint256), totalSupply equals its ETH balance
chainB.wrappedNative (WPLS)            0xA1077a294dDE1B09bB078844df40758a5D0f9a27                          on chain (rpc.pulsechain.com and pulsechain-rpc.publicnode.com agree): name "Wrapped Pulse", symbol WPLS, 18 decimals, 2,058 bytes of code with deposit() and withdraw(uint256), totalSupply equals its PLS balance
deployDeliveryRouter (both)            true                                                                readiness plan goal 2 (one router per chain)
lightClient.programVKey (both)         0x000854b9b72ab6bfca191c95cb131971a17a458c2faebdd216d9dbe874eb4730  light-client/program-keys.json "light-client"
observation.lightClientProgramVKey     0x000854b9b72ab6bfca191c95cb131971a17a458c2faebdd216d9dbe874eb4730  same
observation.observationProgramVKey     0x00cc01bed0a69f5f40b56834cb19c6507238301ebb816806c90fd038ba42edf0  light-client/program-keys.json "fork-observation"
Ethereum genesisValidatorsRoot         0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95  /eth/v1/beacon/genesis of both Ethereum beacon APIs; lc-core ETHEREUM_MAINNET
Ethereum genesisTime                   1606824023                                                          /eth/v1/beacon/genesis of both Ethereum beacon APIs
Ethereum secondsPerSlot, slotsPerEpoch 12, 32                                                              /eth/v1/config/spec of both; lc-core
Ethereum slotsPerPeriod                8192                                                                EPOCHS_PER_SYNC_COMMITTEE_PERIOD 256 x 32
Ethereum capellaForkEpoch, capellaEra  194048, 758                                                         CAPELLA_FORK_EPOCH of the spec; 194048 x 32 / 8192 = 758 exactly
PulseChain genesisValidatorsRoot       0x3357ba0018a2582aeabe4ae847aa17d50a3a99aaeb66293c01f80a83aecd0c90  /eth/v1/beacon/genesis of pulsechain-beacon-api.publicnode.com; lc-core PULSECHAIN
PulseChain genesisTime                 1683785555                                                          /eth/v1/beacon/genesis of pulsechain-beacon-api.publicnode.com
PulseChain secondsPerSlot, slotsPerEpoch 10, 32                                                            /eth/v1/config/spec; lc-core
PulseChain slotsPerPeriod              8192                                                                EPOCHS_PER_SYNC_COMMITTEE_PERIOD 256 x 32
PulseChain capellaForkEpoch, capellaEra 3, 0                                                               CAPELLA_FORK_EPOCH 3 (version 0x0000036c); 3 x 32 / 8192 = 0
chainA.gate.mode                       SealOnly                                                            known issue 1.23 (seal-only gates since 2026-11-10); example config
chainB.gate.mode                       SealOnlyWithRegistry                                                same; PulseChain has no EIP-4788 beacon roots contract (eth_getCode of 0x000F3df6...Beac02 is empty on 369, 97 bytes on 1)
```

The readiness plan's A4 text names the earlier modes (`Enforcing`, `DetectBeaconRootsAndRegistry`); the seal-only modes
replaced them on 2026-11-10 (A2, "Superseded the same day"; known issue 1.23).

Fork schedules, read for the record: Ethereum runs Fulu (version 0x06000000) since epoch 411392, `GLOAS_FORK_EPOCH` is
not scheduled (18446744073709551615). PulseChain stops at Capella (0x0000036c); its Deneb entry (0x0000036d) is at the far
future epoch. The bridge takes no Gloas epoch (the key `gloasForkEpoch` is refused).

## After the broadcast

`ReadBackBridge.s.sol` runs every read-back of `DeployBridge` against the chains once the transactions are mined (the
deploy script's own read-back runs inside its simulation, before sending):

```sh
BRIDGE_CONFIG=<the filled config> forge script script/mainnet/ReadBackBridge.s.sol --tc ReadBackBridge --sig "readBack()"
```

## Dry run

`dry-run/bridge.config.eth-pls.dry-run.json` is the copy used on local anvil forks on 2026-11-25: anvil's default
account 0 as deployer, fake router addresses (`0x1111...1111`, `0x2222...2222`), the verifiers created on the forks,
and that day's checkpoints (the PulseChain one from a single source). Never broadcast it to a real network.
