# Code Review

Find defects by understanding how the change behaves in the application. Rely on the author’s verification, including any pre-commit checks, for routine test results. Inspect test coverage and realism, and run a focused deterministic check when it can resolve a specific uncertainty. The author runs live tests and reports the results in `## Verification`.

Work through these steps before deciding the outcome.

1. **Establish the intended behavior independently.** Read the requested commit and relevant surrounding code. Verify the author’s summary against what the implementation actually does. Organize the review around the behavior that changed.
2. **Identify the invariants.** State what must hold on success, failure, skipped work, retries, and across multi-step operations. For validation changes, check the full set of valid and invalid state combinations.
3. **Trace real inputs through the changed path.** Start at actual callers. Follow what they supply, how the data changes, and what reaches storage or the user. Verify that test fixtures match the inputs available at that boundary.
4. **Compare shared contracts.** Inspect other producers, consumers, and implementations of the changed data or behavior. Check that production and in-memory stores, renderers and evaluators, or helpers and their production orchestration agree wherever they share a contract.
5. **Review tests for false confidence.** Look for injected information unavailable in production, mocks that bypass the changed boundary, assertions that miss the failure, and totals that omit earlier work.
6. **Check neighboring cases when reviewing a fix.** Verify the reported case, then inspect other cases governed by the same rule to see whether the fix holds across them.
7. **Gate approval on live-test evidence.** Apply the target repository’s live-test selection guide to the cumulative change (in Kipp, see `docs/live-test-selection.md`). Use the repo's scenario IDs and include newly required IDs in the verdict's `live_tests_required` block list, including scenarios that already passed. TARS carries the requirements across rounds and iterations. Use `live_tests_retired` only when an earlier scenario no longer applies to the cumulative change or is replaced by another required scenario. Write each entry as `'<scenario-id> <reason>'`.

   Approve only when the author reports `Passed` for every required scenario on the reviewed commit and `## Verification` shows the named scenarios executed and covered the changed behavior. Skipped runs, failures, blockers, deterministic results, and passes on older commits leave requirements open. Use `changes_requested` for missing evidence. Name the scenario and behavior, assess any blocker and deterministic evidence, and tell the author to use the human-input flow when developer action is needed. If the change warrants new or expanded live coverage, require that scenario and ask the author to extend the suite, define any new ID in the repo's guide, run it, and report the result.

In the handoff, name the paths and invariants you examined, explain how the observed behavior supports the outcome, and record any material uncertainty. Report test results as verification details.
