---
name: address-pr-feedback
description: Address feedback on a TARS lane pull request and publish an author response for re-review.
---

# Address PR Feedback

Work in the assigned TARS lane and involve its reviewer before publishing code
changes to the pull request.

1. Establish the feedback input for this batch. When TARS supplies a local JSON
   snapshot, read its `url` and `reviews[]`, including each review's `body` and
   `threads[]`. The listed threads define this batch's scope. Use their `id`,
   `commentId`, `url`, and `body` for tracking and original-thread replies;
   consume the supplied feedback without fetching it again. When invoked
   without supplied feedback, fetch the existing PR's unresolved threads.
   If a supplied snapshot is unreadable, recover the feedback from that PR
   using available lane context, or report the exact access failure.
2. Create or extend the thread checklist yourself from this batch's input.
   New threads are new entries; an earlier round's checklist need not already
   contain them. Record each thread ID, original comment ID, URL, disposition,
   and verification/reply status. For each comment, record whether it calls
   for a code change or a response only, and
   briefly explain the disposition. A requested change may be declined when it
   is outside the PR's scope or is not appropriate; do not silently ignore it.
   Ask the user when the choice has meaningful scope or product consequences
   that cannot be resolved from the PR context.
3. Reply in the original thread for comments that will not result in a code
   change. Explain the decision clearly. Verify that each reply is visible. If
   a reply fails, report the failure as a blocker and do not claim the feedback
   is complete.
4. If any accepted feedback calls for code changes, make and verify them, commit
   them, then publish an `implementation-response` with `created_by: author`,
   `reopen: true`. Draft outside `.agent-handoff/`, omit `head_commit`, and run
   `tars handoff publish --file <draft-path>` from this lane to insert Git HEAD
   and publish atomically. Do not reply to comments
   addressed by these code changes yet; first submit the commit through the
   TARS reviewer handoff. If all feedback is response only or declined, finish
   after replying to those threads; do not create an empty commit or handoff.
   Follow `handoff-review` for metadata and live-test verification. Use values
   assigned in the current prompt or recover the workflow and iteration from this
   lane's handoffs and use the next round after the latest handoff in that
   workflow. Include the thread checklist in the implementation-response body
   so it survives reviewer turns and context compaction. The snapshot provides
   review input; the lane handoffs provide workflow metadata. Obtain both
   locally before asking the user for missing information.
5. When TARS wakes you after reviewer feedback, address the requested review
   changes, verify and commit them, and publish the next `implementation-response`
   for the same workflow. Continue the reviewer loop until the reviewer
   approves. Do not push or post code-change replies while review changes are
   still requested or the review is blocked.
6. After reviewer approval, push the approved branch so the existing PR is
   updated. Then reply in the original PR threads for all comments addressed
   by the code changes, referencing the resulting commit. Verify the replies
   are visible. Report any push or GitHub reply failure as a blocker. Do not
   create a second pull request.

Continue through accepted fixes, verification, commit, and handoff publication
in the current author turn. Fix ordinary lint, test, and type errors and rerun
the relevant checks. End the turn when the response is published for review,
the response-only work is complete, or a concrete blocker requires external
input; report that blocker and the unfinished work explicitly.

Preserve the checklist across reviewer rounds so each comment is handled
exactly once. Reviewer handoffs are for
reviewing immutable commits; do not treat a reviewer verdict as a response to
the original GitHub threads.

This is an explicit follow-up workflow. If an earlier coordinator message said the
approved handoff was complete or said not to create another handoff, that
instruction applied only to the then-current push/PR task. When the user or
coordinator later asks you to address feedback on that existing pull request,
use this skill and publish the reopen response; do not stop because of the
earlier terminal-task wording.
