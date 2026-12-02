# Code Review

Find defects by understanding how the change behaves in the application. Rely on the author’s verification, including any pre-commit checks, for routine test results. Inspect test coverage and realism, and run a focused deterministic check when it can resolve a specific uncertainty. The author runs live tests and reports the results in `## Verification`.

Work through these steps before deciding the outcome.

1. **Establish the intended behavior independently.** Read the requested commit and relevant surrounding code. Verify the author’s summary against what the implementation actually does. Organize the review around the behavior that changed.
2. **Identify the invariants.** State what must hold on success, failure, skipped work, retries, and across multi-step operations. For validation changes, check the full set of valid and invalid state combinations.
3. **Trace real inputs through the changed path.** Start at actual callers. Follow what they supply, how the data changes, and what reaches storage or the user. Verify that test fixtures match the inputs available at that boundary.
4. **Compare shared contracts.** Inspect other producers, consumers, and implementations of the changed data or behavior. Check that production and in-memory stores, renderers and evaluators, or helpers and their production orchestration agree wherever they share a contract.
5. **Review tests for false confidence.** Look for injected information unavailable in production, mocks that bypass the changed boundary, assertions that miss the failure, and totals that omit earlier work.
6. **Check neighboring cases when reviewing a fix.** Verify the reported case, then inspect other cases governed by the same rule to see whether the fix holds across them.
7. **Review live-test selection and coverage.** Independently assess the submitted diff using the target repository’s live-test selection guide when available (in Kipp, see `docs/live-test-selection.md`). Accept the author’s evidence when it shows the selected scenarios ran and cover the changed behavior at the submitted revision. If a relevant check is missing, name the scenario and the behavior it should verify, and ask the author to run it. If a run was blocked, assess the reason, the available deterministic evidence, and any remaining uncertainty. If an existing scenario needs to change or a new one is warranted, identify the behavior that needs live coverage and ask the author to extend the suite, run the new or updated scenario, and report the result in the next handoff.

In the handoff, name the paths and invariants you examined, explain how the observed behavior supports the outcome, and record any material uncertainty. Report test results as verification details.
