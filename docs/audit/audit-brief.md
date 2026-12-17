# Audit brief: zkb.fi bridge

This brief helps a security firm or a grant reviewer scope and price an outside audit. It gives the size of the code, a suggested split into tiers, the main review questions, the checks that already exist, and the practical facts. It does not repeat the detail. For the detail, start with [`README.md`](README.md) in this folder.

Measured on 2026-12-17 on `main` at commit `faadaa2f`. Numbers marked "counted" were counted from the code. Numbers marked "run" come from a command run that day.

## 1. What the system is

zkb.fi bridges messages, and tokens through them, between Ethereum and PulseChain. Each chain holds a light client of the other chain's beacon chain (the consensus layer). The light client stores finalized headers. It accepts a new header only with a Groth16 proof from SP1 (Succinct's zero-knowledge virtual machine). The proof shows that two thirds of a sync committee signed the update. A message is delivered with no further proof system: the bridge contract checks receipt, transaction, log, and ancestry proofs directly against a stored header. A token mediator locks or releases native tokens and mints or burns bridged copies. A fork gate stops new sends when the other chain moves to a state layout that the proof programs cannot read. There is no admin, no upgrade, no pause, and no timelock.

Trust assumptions are in [`known-issues.md`](known-issues.md) section 1: two thirds of the source chain's sync committee are honest (1.7), SP1 and the pinned Groth16 circuit are sound (1.8), and the starting checkpoint of each light client is right (trust assumption 3 in [`README.md`](README.md)). If these fail, a forger can release funds. The daily limit (the forgery bound, 1.3) caps how much.

## 2. Scope

### How the lines were counted

Code lines are non-blank lines that are not wholly a comment. A string-aware counter handled `//`, `///`, and `/* */` comments. For Rust, lines inside an inline `#[cfg(test)] mod` block are counted apart. A close shell approximation for Solidity:

```
grep -cvE '^\s*($|//|/\*|\*)' <file>
```

The Solidity counts below are from `python3 -I count.py $(find src/hardened -name '*.sol' -not -path '*/vendor/*')`. The same counter gave 2,455 Rust code lines for the program set, equal to the count in [`README.md`](README.md) section 3, so the rule is stable. The counter script is not in the repository; the shell line above reproduces the Solidity counts to within a few lines.

### Tier 1: contracts that hold or release funds (Solidity, 3,424 code lines in 35 files)

All in `src/hardened/`, not counting `vendor/`.

```
Light client and verifier wiring                              178
  BeaconLightClient 160, BeaconClock 7, IBeaconLightClient 7, ISP1Verifier 4
Message bridge, proofs, Simple Serialize (SSZ), and
  Recursive Length Prefix (RLP) code                        1,092
  MessageBridge 253, BeaconLayoutLib 286, BeaconProofVerifier 142,
  ReceiptProofLib 111, AmbMessageCodec 92, OpeningProofLib 42,
  ReceiptLogs 72, SSZ 72, IAMB 22
Fork gate and registry                                        548
  BeaconForkGate 341, ForkRegistry 105, ForkShape 94,
  IDepositGate 4, IForkRegistry 4
Token layer and forgery bound                               1,211
  TokenMediator 376, MediatorPayloads 462, QueuedPayouts 90,
  BridgedToken 78, TokenFactory 67, TokenReader 42,
  BoundScheduleLib 34, ExactGasCall 19, 7 interfaces 43
Delivery router (holds value for one call frame)              395
  DeliveryRouter 352, RouterCaller 43
Total tier 1                                                3,424
```

The bridge and mediator are split across external libraries so that each contract creation fits under the per-transaction gas cap. Review each library with the contract that links it.

### Tier 2: zero-knowledge programs and their verifier binding

```
SP1 guest programs (Rust, counted; programs/ does not exist, they are in light-client/)
  light-client/guests/light-client/src/main.rs                9   light-client update (352-byte public values)
  light-client/guests/fork-observation/src/main.rs            9   fork observation (256-byte public values)
  light-client/crates/lc-core/src/ (13 files the guests compile) 2,437
  Total                                                   2,455   plus 926 inline test lines (not in scope)
```

There is no message-evidence program: the bridge checks message evidence on chain, directly (see section 1). The 2,437 lines are the `lc-core` modules `wire`, `update`, `layout`, `observation`, `execution`, `types`, `bls`, `chain`, `ssz`, `abi`, `error`, `lib`, and `profile`. Every byte of them is an input of the program keys, so a change to them changes the keys.

Verifier binding:

- Vendored Succinct verifier, circuit `v6.1.0`: `src/hardened/vendor/sp1-contracts/` (371 code lines: `Groth16Verifier.sol` 311, `SP1VerifierGroth16.sol` 49, `ISP1Verifier.sol` 11). Treat as a trusted dependency, but check it is unmodified. Our build's code hash differs from Succinct's deployed copy and the cause is not found (known-issues 1.21).
- Program keys and compiled program hashes: `light-client/program-keys.json`. Light client key `0x000854b9...4730`, fork observation key `0x00cc01be...edf0`. They are reproducible only with the Docker build (`light-client/scripts/program-keys.sh --force`).
- Binding code: `BeaconLightClient.sol` and `ForkRegistry.sol` (tier 1) pass the key and public values to the verifier; the deploy scripts pin the verifier code hash.
- Deployment scripts, which wrong settings could turn into a wrong pair of contracts but which do not move funds: `script/hardened/DeployBridge.s.sol` 806, `LinkedCode.sol` 178, `RedeployLayers.s.sol` 693, `script/mainnet/ReadBackBridge.s.sol` 21, and `script/testnet/preflight.sh` 163 shell lines.
- `prover/src/checkpoint.rs` (316 Rust lines) computes the starting checkpoint of a light client. It is a trust assumption, so include it here.

Other vendored code, on the message path: Optimism `Bytes`, `RLPReader`, `RLPErrors`, and `MerkleTrie` at tag `op-contracts/v8.0.0` (324 lines, changed only in import paths). Pins and diff commands: [`README.md`](README.md) section 4.

### Tier 3: off-chain services (optional, suggested out of scope)

```
prover/src/ (without local_network and signed_beacon)       11,302 Rust code lines (includes checkpoint.rs above)
light-client/crates/lc-core/src/ not in a guest              2,106
light-client/lc-message/src/                                   198
explorer/backend, bots, indexer, core, shared (TypeScript)  about 26,000
```

Reason: the prover can only cause a refusal or a stall, because every proof is checked on chain and the prover holds no key that a contract trusts. Message delivery has no proof system, so the delivery code never trusts the prover. The backend and bots hold only a small operating wallet and no trusted role. A cheap review of the claim "the prover cannot cause a false head or false delivery" is useful; a full review is not needed. [`README.md`](README.md) section 3, tier 3, lists exceptions to check (liveness, and deployment files that feed the interface).

Not in this repository: the stateful operator server that sends transactions.

### Out of scope, for clarity

Test helpers and test doubles: `test/` (125 Solidity files), `test/mocks/` (191 lines, 11 files), `src/testnet/` (37 lines: faucet and test tokens), `src/hardened/vendor/multicall3/` (131 lines, used by tests), and `script/testnet/` deploy helpers. The web interface (`explorer/web`, `explorer/terminal`, and the like) holds no funds. It gives users advice about forks, see known-issues 1.5.

### Size summary, to price

```
Tier 1  Solidity                    3,424 code lines
Tier 2  Rust guest programs         2,455 code lines
Tier 2  vendored verifier             371 (confirm unmodified)
Tier 2  deploy scripts and checkpoint  1,677 + 21 + 316 code lines (plus 163 shell lines)
Tier 3  Rust off-chain             13,606 code lines (optional)
```

## 3. What reviewers should focus on

The base facts are in [`known-issues.md`](known-issues.md) and [`hardened-findings.md`](hardened-findings.md). Do not report accepted risks again unless you disagree with the reasoning.

1. **The proof binding.** Does a light-client update stay bound to stored state, the right chain, the right committee period, and the right program key? A past critical finding here was an unbound next committee that could sign a forged head (HB-01). Check the 352-byte and 256-byte public values field by field against `BeaconLightClient.sol` and `ForkRegistry.sol`.
2. **Message delivery.** Receipt, transaction, and log proofs, the emitter check, the block-hash and ancestry position rules, and replay protection in `MessageBridge`. Past findings: layout rows pointing at fields that proposers write (HB-03, HB-04), and a deposit with more than 32 logs stuck (HB-05). The tests in `test/hardened/ForgedMessage.t.sol` list the 16 attacks already tried.
3. **The fork gate and fork handling.** `BeaconForkGate`, `ForkShape`, and `ForkRegistry`: judging a state by shape and not by version name, the seal rule, and the boundary of the Gloas fork on Sepolia. Known trade-offs are 1.5, 1.6, 1.9 to 1.12, and 1.23. A deposit into a route that cannot follow a fork must not be stuck forever (HB-02).
4. **The forgery bound, daily limit, and payout queue.** `TokenMediator`, `MediatorPayloads`, `QueuedPayouts`, and `BoundScheduleLib`: the share of a token that one window may release, the age schedule, the seven-window maturity of inflows, and the queue of entries that wait for allowance. Two review rounds already found flaws (HB-08). Ask: can a forger take more than the stated share? Can an honest user be starved or stuck? Can a parked entry with a call block the queue? Residuals are in known-issues 1.3.
5. **The delivery router.** `DeliveryRouter` and `RouterCaller`: tip, unwrap, the user call, and the `sweep` function (see the first entry of known-issues, which explains that `sweep` is not a drain). Past finding: HB-07, a top-up from another sender's tokens.
6. **Deployment linking.** `LinkedCode.sol` and `DeployBridge.s.sol`: library link sites, immutable read-back, and the verifier code hash pin.
7. **Rust and Solidity agreement.** The position rules and layouts exist twice, in `lc-core` and in the contracts. A difference between the two is a way to stall or to forge. The 91 shared fixtures in `light-client/tests/fixtures/message/` test this.

## 4. Existing assurance

- **Forge tests (run 2026-12-17, `forge test --summary`, Foundry 1.9.0):** 1,026 passed, 0 failed, 0 skipped, in 83 suites. By count of source: 26 fuzz test functions and 23 invariant functions in four files (`RealBridgeInvariant`, `MediatorRouterInvariant`, `ForgeryBoundInvariant`, `TokenMediatorInvariant`). Long runs use `script/test-deep.sh` (50,000 fuzz runs, 2,000 invariant runs of depth 100); they were not run for this brief.
- **Coverage gate:** `script/coverage-check.sh` requires 100 percent line, branch, and function coverage of the contracts, excluding `vendor`, `test`, `script`, and `mocks`. It was not run for this brief. The last recorded run was 2026-10-27 and is out of date; run it yourself.
- **Rust tests:** 718 `#[test]` functions in `light-client/` and `prover/`, counted and not run for this brief. Earlier run figures (2026-10-27): 295 and 206 passed.
- **Real data:** a real Groth16 proof of the current light-client key verifies against the vendored verifier (`test/hardened/SP1VerifierGroth16.t.sol`). Real Ethereum and PulseChain updates, states, and receipts are on file. Open gaps: no real transaction bytes and no real Ethereum historical-path check yet (known-issues 2.1, 2.7, 2.8).
- **Mutation checks:** `docs/light-client-layout/test-plan.md` Part C lists 47 mutations (M-1 to M-47), each naming the tests that must fail; the team reports the gate mutations M-39 to M-47 as failing as expected, and the rest are not re-run. `test/hardened/ForgedMessageMutants.t.sol` removes one delivery check at a time from a test copy of the bridge (no emitter check, no trie hash link, no block-hash position rule) and shows the forged take by token age. The six `test_review_*` tests of HB-08 each fail on the code before the fix; no mutation list covers the forgery bound itself.
- **Previous reviews, all internal:** two red teams of the earlier design (findings H-01 to H-23 and R2-01 to R2-15), eight findings in the current design (HB-01 to HB-08, all fixed, see [`hardened-findings.md`](hardened-findings.md)), and a comparison with other light-client bridges (gaps G-01 to G-08). Status of each: [`known-issues.md`](known-issues.md) section 3. No external audit has taken place (2.13).
- **Accepted risks (owner's decisions):** no refunds (1.1), a failed release is final (1.2), no admin, upgrade, or pause (1.4), sync committee concentration on PulseChain (1.7), SP1 as the only proof system (1.8). The forgery bound is a limit, not a prevention: before a token is 30 days old a forger can take the whole record, and afterwards a share per window that falls from 25 percent to 10 percent (1.3). The plan to confirm these in writing before mainnet is in [`docs/decisions/2026-11-10-mainnet-readiness.md`](../decisions/2026-11-10-mainnet-readiness.md) section F, "S4".
- **Status note:** the status line of known-issues 1.3 says the per-token schedule is "not deployed". The deployment file shows that the current testnet contracts were built from commit `37db7e7d` on 2026-12-11 and that commit is on `main`. I did not check whether that build includes the schedule. Ask the team to correct the line before the freeze.

## 5. Practicalities

- **Commit to freeze:** to be chosen. We recommend an annotated, signed tag (for example `audit-freeze-1`) on a commit where `forge test` and the Rust tests pass and the audit documents are current, and that the audit and any fix review use that tag. The checklist in the mainnet plan (section "Checklist", contracts) requires "commit tagged and frozen; audit done; fixes reviewed; testnet redeployed from the audited commit".
- **Repository:** `github.com/zkbfi/zk-bridge`, public, branch `main`. Clone with `--recurse-submodules`.
- **Build and test:**

  ```
  forge build
  forge test                                  # 1,026 tests
  script/coverage-check.sh                    # coverage gate, includes the forge suite
  script/test-deep.sh                         # long fuzz and invariant runs
  (cd light-client && cargo test --offline)
  (cd prover && cargo test --offline)
  light-client/scripts/program-keys.sh --force   # reproduces the two program keys, needs Docker
  ```

  Toolchains and exact versions: [`README.md`](README.md) section 8. Solidity 0.8.28, Ethereum virtual machine target `shanghai`, SP1 6.8.x.
- **Testnet deployment** (Sepolia chain 11155111 and PulseChain testnet v4 chain 943; current contracts only; file `deploy/deployments/sepolia-pls943.json`). The message and token layer was redeployed on 2026-12-11 from commit `37db7e7d698079b1d04b382bad33a742428dae0a`. Several lower layers are older, and each entry names its own source commit.

  ```
  Both chains, same address on each
  MessageBridge      0xa58a852F79E12aE9A9bd463d870f6A3D8dAF5c41   e2748986  2026-12-06
  BeaconForkGate     0x85fbe4c5f7992fbd97a8e4dafc821fad3b0d20f3   cf63fff9  2026-11-11
  ReceiptProofLib    0x894e53676cf00ec0d280ffDc4929a9163b2b0341   e2748986  2026-12-06
  OpeningProofLib    0x3b452fd93F913158F69DD19cBe7D133fEB6D7529   e2748986  2026-12-06
  BeaconLayoutLib    0x0c140781ad39da7ac6e5D25c9bB43d69D85B9329   e2748986  2026-12-06
  MediatorPayloads   0x630F785A0b728F1dD6F048F6ff674b559E126352   37db7e7d  2026-12-11
  QueuedPayouts      0xecBC344E467594bbc5c4b94331Dd99a69606bEDb   37db7e7d  2026-12-11
  TokenFactory       0x500d11e205b3b12c1Deaf2e86974bf7f3C106E33   37db7e7d  2026-12-11
  TokenMediator      0x22E2145B1e0C2C7EB1748413A101db008C25b403   37db7e7d  2026-12-11
  DeliveryRouter     0xF268EeE7592654f203069155e8172B1A1a3ff74D   37db7e7d  2026-12-11
  RouterCaller       0x87AC541d99777477de7450B046ffc8847cF124d8   37db7e7d  2026-12-11

  Sepolia only (chain 11155111), deployed 2026-10-29, commit 4e86885
  BeaconLightClient  0x64ddc23ff43ea0cd2ce9a13ef6681ee651e76e4e   follows PulseChain testnet
  SP1Verifier        0xF7110fA5dF18509733C11B644eC3EDAC19E27f67

  PulseChain testnet only (chain 943), deployed 2026-10-29, commit 4e86885
  BeaconLightClient  0x1dbbcc0bc25de5f6ae122fb0009b3ee4931fd958   follows Sepolia
  BeaconLightClient  0x759b764D7FE6e0adC97CfD00Eca886Ff53f6A329   follows PulseChain testnet
  ForkRegistry       0x0f094a965f280599b41f57a5182955f4afad063f
  SP1Verifier        0xB01856AbEf5b971019F1d25630450cc6bcbAFB21
  ```

  Test tokens and wrapped native tokens are in the file and are not in scope. Nothing is deployed on Ethereum or PulseChain mainnet. Source verification links (Blockscout, Sourcify) are in the file.
- **Licence:** MIT. `LICENSE` at the root, and a licence identifier header on every Solidity file.
- **Contact:** to be added (placeholder: `<security contact address>`).
- **Questions to settle with the reviewer:** whether the audit is a single report or a report plus a fix review (the mainnet plan, decision D15), and which tiers to price.
