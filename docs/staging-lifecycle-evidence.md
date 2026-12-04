# Staging lifecycle rehearsal

The hosted rehearsal used the Woven `cflag/staging` scope and Flagship app `3f0750d0-73ce-4a0c-aa88-20d7bc54f2f7`. The API candidate from commit `f78b5cd` served as Worker version `84feadb8-9282-4d6a-9dfa-79ae9173a3dc`. The existing staging human approver approved the synthetic publications and lifecycle actions, and the existing service operator executed them. No Access policy or role was changed for this rehearsal.

## Pause, resume, and stop

Synthetic run `cc520eb5-7037-4bd9-ad3f-b9c2786aef6c` used flag `lifecycle-rehearsal-5501c878091a`, policy revision 1, and confirmed policy digest `02130a8af472d6ea362c927fb2539937bbde45df66dbcb82e2c4a0a2fd3bcfbd`. Before pause, the fixture observed both control and treatment and completed snapshot `ae6b1ff4-20ae-4e40-987c-9a89bf0bc996` at fact watermark 2.

- Pause was acknowledged at lifecycle revision 2 and boundary `1796187401334` ms. A separately approved stop at the stale revision 1 was rejected with 409, and the pause retry returned the same run.
- The two acknowledged exposures replayed with the same receipts. Their pending synthetic outcomes were accepted after pause, at sequences 3 and 4.
- Twenty new synthetic experiences were attempted while paused. Seventeen returned an unenrolled baseline and three returned 503 without completing an enrolled experience. A subsequent read-only Data Studio inspection showed that all three retained revision-1 enrolled decisions after the pause boundary: one control and two treatment. Their effect flags were zero. The fact owner recorded the pause hold from `1796187401334` through `1796187420220`, beginning at sequence 2; the three synthetic subjects had no earlier assignments and no exposure receipts, and no fresh exposure appeared during the hold. The fixture's 503 response does not expose the precise rejection reason. The local fact-gate smoke test explicitly verifies the `enrollment_held` reason and delayed pre-boundary work.
- Resume reconciled the confirmed policy and opened lifecycle revision 3 at `1796187420220` ms, before the original enrollment end. Both variants were subsequently observed again.
- Stop reached terminal lifecycle revision 4 at `1796187423353` ms. A stale revision-3 pause and a revision-4 resume approval both returned 409. Twelve subsequent new experiences returned unenrolled baseline. The original snapshot remained identical and readable.
- The administrator audit recorded one pause, resume and stop, each linked to a human approval, the service operator and original policy revision 1. Independent Flagship read-back was disabled with the excluded default and matched the last recorded observed digest.

## Rollback and overlapping work

A separate synthetic run, `c7bad6f2-d4c2-409c-aec0-be22c0f491a3`, used flag `lifecycle-rollback-9cc9dd5135e4` and policy revision 1. Both variants were observed before rollback. An initial snapshot, `b06801bd-7243-4dfe-832b-46d6e78169a3`, completed at watermark 6.

Twelve distinct new exposure requests, one report submission and the approved rollback were dispatched concurrently. Eleven exposures completed before the acknowledged rollback boundary `1796187525529` ms and one returned unenrolled baseline; none of these requests produced a post-boundary enrolled receipt. The report submission returned 202 and job `7c77ca92-43aa-40a3-bb98-9784a6d3242a` completed. Two earlier exposure receipts replayed unchanged, and their outcomes were accepted. The same rollback request replayed successfully, and a new resume approval was rejected with 409. The administrator audit recorded one rollback at lifecycle revision 2 and retained original policy revision 1. Independent Flagship read-back was disabled and matched the audit digest. The later report remained readable at watermark 16. A read-only catalog inspection confirmed that both original snapshots remain stored at policy revision 1 with their original watermarks, 2 and 6.

## Restoration and limits

The fixture's original deployed version `aef3ee5f-267e-4615-a58f-9e37eccdd59d` was restored at 100% after the rehearsal. The earlier pilot report remained readable at watermark 14. Both synthetic runs and their disabled flags remain in staging for evidence retention; no cleanup was performed.

The local lifecycle tests deliberately return the prior enabled definition after a successful disable, verify that the operation remains pending and a fresh exposure is explicitly `enrollment_held`, and then retry after the updated definition becomes visible. They also cover delayed pre-boundary exposures, report preservation, revocation and recovery, expiry, terminal rollback, and restart. Flagship management read-back is not proof that every edge has converged, and out-of-band concurrent edits remain outside the controller's compare-and-swap guarantees.
