# CP-ocp-083 discriminator-test checkpoint
- **Relay**: report | Associate-GPT → Partner-GPT ses_e85c13ca3ffevhz1nh3Xc5WPDs
- **Created**: 2026-10-26T18:07-05:00
- **Subject**: Recoverable test checkpoint; T11 wording and strengthened T8d await production repairs
- **Related**: CP-ocp-083 v0.3 §9.1; v0.2 confirmation relay; task session ses_e85bc8f5dffeFmORD2sSbAQS7z

---

## Latest checkpoint: both production repairs received and discriminator-verified

This section supersedes the pending-repair statements in the earlier checkpoint record below. Caller fix `4055e2b17ad8e3e8c8365a12a7153eecd2e8c72f` was cherry-picked as `8c2d1180b41a7cf3e6db3020bbe10a34ac107666`, without duplicating the original production commit.

- `tmp/cp083/repairs`: strengthened native never-ending-command T8d and exact failed-form T11 **2 pass / 0 fail**, 12 assertions. The registration job cancels and its observer ends; the failure report contains both LAST_REPLY provenance and EARLIER_WORK.
- `tmp/cp083/repaired-types`: Core `typecheck:tsc` **PASS** on the repaired pin.
- `tmp/cp083/repaired-mutants`: new `registration-cancel` guard removal and the `undelivered` removal both genuinely turn their selected test red; both production buffers restored byte-for-byte. The original 12 were already executed in `mutants2`; this adds the thirteenth and requalifies T11 against its now-green stronger baseline. The mutation runner accepts optional IDs for bounded reruns.
- **Still not run:** the entire 43-case file on 4055 after these two production repairs; all thirteen mutations as one run on 4055; correctly placed sibling-suite regression rerun; Full/native/Opus acceptance. The earlier 43/0 and 86/0 receipts remain precisely scoped to their earlier tree/test form. No all-green final-pin/whole-system claim follows from these focused checks.
- Retain the worktree. All invoked test/mutation/typecheck children have returned terminal receipts; no test is intentionally left running. Latest checkpoint adds only test instruments and this addendum; no own production repair.

## Coordinates and authority

Only the delegated `cp-ocp-083-tests/worktree`, branch `agent/cp-ocp-083-tests`, was edited. Base was `ee0e63d5ea5c8e4ca1fcddd115265fe67c53ed26`. Production `e75f0953d1b683dfdd451c371f396a5dfa96ff5c` was cherry-picked as `65a1f9a24bde53c31db4220270b52006994e7f5c`; the earlier message-only commit has an identical tree. No production edits are retained. No merge, launch, credentials, paid route, production DB, or cleanup was performed.

Initial test commit: `5e13a0cb568da2336e053ea18cd913db58a47cbc` (five exact test paths). The subsequent checkpoint adds the strengthened never-ending-command T8d and this report. Keep both test commits when resuming/cherry-picking. Neither commit represents production acceptance.

## Implementation and size

- Real ShellTool, native Shell service, Job, Session, SubagentJob, scripted credential-free TestLLM.
- The shell's context/compaction/generate hooks really register. The ACF delegation hook also registers, so request-only status is exercised rather than copied into tests.
- Scoped instance-method instrumentation and Deferred/Bus/Job-version gates; no new polling. The old Track E polling sampler is disabled for the opt-in shell graph.
- A pre-construction wrapper of real `Job.make` exposes when its existing `changed` wait is actually entered. This distinguishes a held coordinator from a reply whose Step.Ended event merely fired.
- Shell result gates retain real process creation and output; explicit fast/inline/registration/Stop schedules control existing boundaries. No product test seam was added.
- The schema oracle was captured through the real registry on ee0 **before** production was cherry-picked, then frozen as JSON.
- Size exceeded the rough 600–900 forecast: 1,336 physical test lines before the last T8d strengthening, 167 mutation-instrument lines, 57 runner lines, 21 schema-fixture lines, and 44 net shared-harness lines. The extra space carries 43 cases and their event-driven schedules; no required cases were dropped to fit the forecast.

## Verified receipts (all below this worktree's `tmp/cp083/`)

| Receipt directory | Result and exact scope |
|---|---|
| `final1` | 43 pass / 0 fail, 233 assertions, before strengthening T11's failed-form wording and T8d's never-ending command |
| `repeat-final` | randomized seed 8303, two iterations: 86 pass / 0 fail, 466 assertions, same pre-strengthening scope |
| `checkpoint-types` | Core `typecheck:tsc` PASS after the T11 wording assertion; before the final T8d strengthening |
| `mutants2` | all 12 original §9.1 guard removals produced a red selected test; each source buffer restored byte-for-byte; no syntax/service-loading failures masqueraded as kills |
| `t11-wording` | 0 pass / 1 fail: exact failed-form wording assertion is red, as required; the final checkpoint keeps this failing discriminator |
| `regressions` | 72 pass / 63 skip / 35 fail across shell, named-path and two Track E files; **not a qualified preservation result** (venue issue below) |

Do not describe the final strengthened checkpoint as 43/0: those green receipts preceded the two stronger assertions. Do not claim the new registration-cancellation mutant has run. The final never-ending T8d still needs its first receipt and the production fix.

## T1–T13 coverage

T1: frozen schema on primary/compaction/generate/refuse, on/off/on shared-schema preservation, ignored off-switch attach. T2/T3: native late wake/ack, no implicit hold, Stop preserves unmarked work, unmarked synthetic remains a steer. T4: sync/async actual hold versus execution closure, receipts, two distinct notices, out-of-order completion debt. T5: raw identity/debt/earlier answers, follow-up early/bundle exclusion, projected compaction with raw-store classification, non-interrupt failure and subsequent invocation debt. T6: mixed subagent/command results under allow/refuse, stored status, exhaustion suppression, command-only no-trigger. T7: held owner/parent/root Stop, shell removal, passive exit during census, byte-identical command-free summary, TUI/person/unmarked controls, fence/successor and own/descendant closure races. T8: marked/unmarked Ctrl+B, interruption after promotion, completion before publication, forced finished-with-notification inline owner, registration interruption. T9: real timeout/removal ends a held child's debt. T10: actual restart sweep, async/foreground owners, first admission preserved, evidence/ordinary/unmarked controls, no re-run. T11: admission exhaustion, completed and failed reports. T12: legacy record decode/no debt. T13: root never held and native wake.

## Original mutation matrix

`owner→T4`, `command-of→T5`, `census→T7`, `upstream-delivery→T7`, `steered→T7`, `fence→T7b`, `own-closure→T7c`, `handoff→T8b`, `inline-ack→T8c`, `recovery-admitted→T10 ordinary`, `undelivered→T11`, `schema→T1`.

The census/handoff mutants were killed by bounded test timeouts, the other ten by assertions/expected conflict behavior. First pass caught 11/12: owner survived an early-release T4. T4 was corrected to race the real coordinator's hold against closure; the second pass caught 12/12. After the T11 production repair, rerun its unmutated case and undelivered mutation so the new failed-form baseline is green. Add/run a thirteenth mutation removing the new registration onError cancellation guard once its actual source pin is supplied.

## Confirmed production repair owed: T11

`t11-wording/stderr.txt` shows the actual failed report has the missing-command header followed by `Earlier work in this run (partial, not the failure above):` and the yield. It lacks `Last reply (written before that result could arrive):`. The test now requires both provenance and partial-work labeling. The caller owns the tiny formatter correction; preserve subagent-only public bytes. No test was weakened to accept the implementation.

## New source-audit repair owed: T8d

Caller accepted Opus S1 at approximately 18:07: interruption after `command` forks its observer and before it returns can leave a foreground job and observer alive indefinitely. The original T8d let a finite native command finish after interruption, so it did not discriminate that lifetime. The checkpoint now uses a 600-second native sleep, interrupts at the existing after-fork registration gate, requires the captured job to be cancelled, and then requires the observer's late read/exit. It does not release a result gate to rescue the observer. Production cancellation guard and its mutant remain caller-owned and unrun here. This does not broaden into repairing the accepted jobs.start-to-registration native window.

## Instrument limits and residuals

1. **Sibling-suite venue contamination:** the runner's HOME/TEMP roots were placed under the Git worktree. External-directory fixtures can therefore inherit the surrounding project boundary. The 35 permission failures are not evidence of a CP-083 regression; a correctly located non-Git test venue is required to classify them. The caller already has its own reduced-suite receipt. Do not use this wrapper to certify external-directory preservation without moving its run roots out of the repository. No Full was run here.
2. **Pre-hold failure timing:** the first T5 version sent a follow-up after Step.Ended but before the coordinator entered its actual hold. It timed out after `execution.failed` followed by a fresh execution (`failure3`), without returning the failed result. Waiting on the real hold made the intended held-case pass. This is an unresolved earlier boundary, not an established CP regression, a resolved native defect, or a claim that every immediate follow-up/error interleaving works. Reproduce by removing the `expect-hold`/`coordinator-held` barrier in that T5 case; preserve the failed receipts for the lead's assessment.
3. Restart is exercised with real persisted records and the real recovery sweep, not an OS process-crash test. Ctrl+B's registry publication and finished-race outcome are forced at existing service boundaries; the caller owns native end-to-end walks.
4. Shell removal/Job cancellation is tested, not process-death timing. No new process-death guarantee is asserted.
5. Reduced graphs were not rewritten to require SubagentJob. All mutated production buffers were restored; `git diff -- packages/core/src` was empty before this checkpoint.

## Resume plan

Receive the caller's production fixes; cherry-pick only that supplied commit. Run strengthened T8d and T11, typecheck and the focused file. Add the registration-guard mutation at its actual anchor; rerun the undelivered mutant against a green T11. Keep Full/native/Opus audit with the caller. Retain this worktree, its test outputs and dependencies; no cleanup is authorized or attempted.
