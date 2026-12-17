# Forgery bound mutations

This file records a mutation run over the forgery bound (the daily outflow limit of each token). It answers one question for the audit: do the tests of the bound fail when the bound breaks? The brief said that no mutation list covered the bound (`docs/audit/audit-brief.md`). This list covers it now.

## Scope

- Source under test: `src/hardened/mediator/TokenMediator.sol`, `QueuedPayouts.sol`, `MediatorPayloads.sol`, `BoundScheduleLib.sol`.
- Rules checked against: `docs/hardened-build-contract.md` (the bound, and "Refusals and parked entries (decision 2026-12-11)"), `docs/decisions/2026-12-04-forgery-bound-decision.md`, `docs/decisions/2026-11-25-forgery-bound-design.md`, `docs/audit/known-issues.md` 1.3.
- Test set for every mutant: `forge test --match-path 'test/hardened/{mediator/TokenMediator*,invariant/ForgeryBound*}.t.sol'`. That is 14 suites and 158 tests on the real code, all green before the run.

## Method

1. Each mutant changes one or more exact lines of the source, with no other change. Every changed text occurs once in its file.
2. The test set runs once per mutant. A mutant is killed when at least one test fails.
3. After each run the file is restored with `git checkout`, and the worktree is checked clean before the next mutant.
4. A surviving mutant is either equivalent (the same behavior on every input, explained below) or a test gap, which gets a focused test. The test must pass on the real code and fail under the mutant.

## Result

- 50 mutants. 47 killed on the first run. 3 survived.
- M-09 and M-11 survive because they are equivalent. Neither needs a test.
- M-40 survived because no test called `releaseParked` on an entry that was queued and not parked. The new test `test_native_aRetryOfAnEntryThatIsNotParkedRevertsAndPaysNothing` closes it (commit 6b7a452b in the worktree branch). It fails under M-40 and passes on the real code. That one check was run by hand, not in the full run.
- Final count: 48 killed, 2 equivalent, 0 test gaps open.
- The real code showed no bug in this run. Every mutant that changes behavior is caught by at least one test.

## The mutations

| Mutant | Mutation | Verdict | Result |
|---|---|---|---|
| M-01 | schedule: uncapped below 30 windows becomes uncapped up to 30 (<= for <) | Killed | 6 failed of 158; first: `test_schedule_aQueueCarriesAcrossThePhaseBoundary` |
| M-02 | schedule: stepped phase starts one window late (> for >=, so day 90 keeps 25%) | Killed | 4 failed of 158; first: `test_schedule_aQueueCarriesAcrossThePhaseBoundary` |
| M-03 | schedule: uncapped period is 29 windows | Killed | 5 failed of 158; first: `test_schedule_aYoungNativeTokenPaysWholeAtOnce` |
| M-04 | schedule: first cap 20% instead of 25% | Killed | 9 failed of 158; first: `test_schedule_aCopysAgeStartsAtItsFirstMintAndBurnsDoNotResetIt` |
| M-05 | schedule: stepped start 25% instead of 24% | Killed | 28 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-06 | schedule: step length 31 windows instead of 30 | Killed | 25 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-07 | schedule: step of 1.01 points instead of 1 point | Killed | 2 failed of 158; first: `test_schedule_nativeAllowanceFollowsTheAgeFromTheFirstRelay` |
| M-08 | schedule: floor 9% instead of 10% | Killed | 1 failed of 158; first: `test_schedule_theFloorIsTheLowestShare` |
| M-09 | schedule: step ends at floor by <= (EQUIVALENT candidate: both branches give 1,000 at reduction 1,400) | Equivalent | Both branches return 1,000 at the one reduction where they differ (1,400). |
| M-10 | schedule: mediator floor (boundShareBps) no longer applied to the schedule | Killed | 5 failed of 158; first: `test_aRecipientThatTheTokenRefusesRevertsTheDeliveryAndStaysWaiting` |
| M-11 | age: never-relayed token reads as zero share instead of uncapped | Equivalent | `UNCAPPED_SHARE_BPS` is 0, so `return 0` is the same value. |
| M-12 | age: measured from the epoch, not from the first relay | Killed | 10 failed of 158; first: `test_schedule_aCopysAgeStartsAtItsFirstMintAndBurnsDoNotResetIt` |
| M-13 | age: first relay reset on every relay | Killed | 45 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-14 | schedule: step one window early (age 119 already reduced) | Killed | 1 failed of 158; first: `test_schedule_theShareAtEachBoundary` |
| M-15 | maturity 7 -> 6 (constant) | Killed | 11 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-16 | maturity 7 -> 8 (constant) | Killed | 39 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-17 | maturity check: an inflow 7 windows old already counts as matured (< for <=) | Killed | 10 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-18 | base: the share is taken of the base less what the queue owes | Killed | 14 failed of 158; first: `test_minBase_aFreshNativeTokenWaitsSevenWindows` |
| M-19 | allowance rounds down instead of up | Killed | 31 failed of 158; first: `test_gas_aParkingCallIsMeasuredAgainstTheTransferReserve` |
| M-20 | window snapshot never stored, so the allowance refills on every call | Killed | 8 failed of 158; first: `test_native_aRefusedEntryIsParkedAndTheLineGoesOnInTheSameCall` |
| M-21 | allowance not reduced by what a window counted | Killed | 10 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-22 | count can exceed what the caller asked for | Killed | 66 failed of 95; first: `setUp` |
| M-23 | a native release is also counted as an inflow of the base | Killed | 13 failed of 158; first: `test_minBase_aRoundTripStaysYoungAndNeverRaisesTheAllowance` |
| M-24 | inflow bucket ignores its window tag (older inflows pile into the current bucket) | Killed | 10 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-25 | copy base leaves out the counted, unminted value of the head entry | Killed | 1 failed of 158; first: `test_review_aCopyEntryWithACallCompoundsLikeAPlainOne` |
| M-26 | payout does not lower the record of a native token (books) | Killed | 55 failed of 158; first: `test_gas_aParkingCallIsMeasuredAgainstTheTransferReserve` |
| M-27 | books: a new release ignores parked entries | Killed | 2 failed of 158; first: `test_native_aNewReleaseCannotTakeWhatAParkedEntryOwes` |
| M-28 | books: off by one, a release may take 1 wei more than the books allow | Killed | 1 failed of 158; first: `test_native_aNewReleaseCannotTakeWhatAParkedEntryOwes` |
| M-29 | ReleaseRefused swallowed: a refused direct release returns quietly | Killed | 11 failed of 158; first: `test_aTokenThatRelaysDuringAReleaseAndThenRefusesRevertsTheNestedLockToo` |
| M-30 | a new release overtakes a queue that is ahead of it | Killed | 1 failed of 158; first: `test_native_theQueueIsFirstInFirstOutAndNothingOvertakesIt` |
| M-31 | a release with a call is paid in parts at admission | Killed | 5 failed of 158; first: `test_review_aCopyEntryWithACallCompoundsLikeAPlainOne` |
| M-32 | queued total not raised when a release queues (books) | Killed | 35 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-33 | queue head leaves without lowering queuedTotal (books) | Killed | 2 failed of 158; first: `test_native_aRefusalAtPayoutParksTheEntry` |
| M-34 | midnight alignment shifted by one hour (all three window computations) | Killed | 2 failed of 158; first: `test_minBase_aDepositCountsFromTheEighthWindowAfterIt` |
| M-35 | queue: head advanced twice on each leave (skips the next entry) | Killed | 9 failed of 158; first: `test_guard_aCallbackThatExecutesAMessageGetsCallbackFailedAndTheMessageStaysDeliverable` |
| M-36 | queue: head not advanced after a complete entry | Killed | 8 failed of 158; first: `test_guard_aCallbackThatExecutesAMessageGetsCallbackFailedAndTheMessageStaysDeliverable` |
| M-37 | queue: a call-release is paid in parts (not whole when complete) | Killed | 8 failed of 158; first: `test_guard_aCallbackThatExecutesAMessageGetsCallbackFailedAndTheMessageStaysDeliverable` |
| M-38 | parked entry paid to the caller, not to its recipient | Killed | 26 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-39 | retry of a parked entry that is still refused is swallowed (no ReleaseRefused) | Killed | 1 failed of 158; first: `test_native_aRetryWhileStillRefusedRevertsAndTheEntryStaysParked` |
| M-40 | releaseParked does not check that the entry is parked (NotParked) | Killed after a new test | Survived the first run. `test_native_aRetryOfAnEntryThatIsNotParkedRevertsAndPaysNothing` (commit 6b7a452b) fails under it. |
| M-41 | refused plain entry keeps no allowance refund (window loses the counted allowance) | Killed | 5 failed of 158; first: `test_native_aCompletedParkedEntryLeavesTheHeadWhereItIs` |
| M-42 | parked total not raised on park (parked entry is not in the books) | Killed | 7 failed of 158; first: `test_native_aCompletedParkedEntryLeavesTheHeadWhereItIs` |
| M-43 | parked amount counted in queuedTotal as well as parkedTotal (double count) | Killed | 2 failed of 158; first: `test_native_aRefusalAtPayoutParksTheEntry` |
| M-44 | ReleaseParked carries the wrong queue index | Killed | 1 failed of 158; first: `test_native_aRefusalAtPayoutParksTheEntry` |
| M-45 | a parked plain entry keeps its whole value as remaining (allowance counted twice) | Killed | 8 failed of 158; first: `test_gas_aParkingCallIsMeasuredAgainstTheTransferReserve` |
| M-46 | a copy's first relay is not marked (its age does not start) | Killed | 10 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-47 | copy queue bound takes the wrong side (native instead of bridged) | Killed | 42 failed of 158; first: `test_copy_aZeroSupplyCopyMintsTheFirstReleaseWholeThenTheSupplyBoundsIt` |
| M-48 | floor: the mediator floor passed as zero to the share of a token | Killed | 4 failed of 158; first: `test_callToAnotherReceiver_afterTheCopyExistsKeepsThePayoutWhenTheCallRefuses` |
| M-49 | queue entry for a release with a call stores the whole value as remaining (count not kept) | Killed | 12 failed of 158; first: `test_guard_aCallbackThatExecutesAMessageGetsCallbackFailedAndTheMessageStaysDeliverable` |
| M-50 | one-shot: a deliverRelease that is refused for a copy mints anyway (ReleaseFailed branch emits nothing) | Killed | 1 failed of 158; first: `test_aMintToTheZeroAddressFailsAndMintsNothing` |

## Notes on the results

- M-22 (the count can exceed the request): the run reported 95 tests, not 158, for that mutant. The failures still show it is killed. The short count was not investigated.
- M-40 would be a real defect if the check were removed, though the code has it today. Without the check, `releaseParked` on a queued entry ahead of the head would pay it out of order. The head would then move past the entries still waiting, and those entries would sit in the queued total with no way to be paid. The check is the only thing that prevents this, so the test pins it.

## Equivalent mutants

- M-09. The schedule's step test is `reduction + STEP_FLOOR_BPS < STEP_START_BPS`. With `<=`, the two branches only differ when `reduction + 1,000 = 2,400`, that is at `reduction = 1,400`. There the first branch gives `2,400 - 1,400 = 1,000`, and the second gives `STEP_FLOOR_BPS = 1,000`. The same value on every input.
- M-11. A token never relayed returns `UNCAPPED_SHARE_BPS`, which is the constant 0 (`MediatorPayloads.sol`). Writing `return 0` gives the same value. The existing view test asserts that value.

## Reproduce

For each mutant: apply the text change, run the test set above with `forge` (from `~/.foundry/bin`), record the verdict, then restore the file with `git checkout -- <file>`. Check `git status` is clean before the next mutant.
