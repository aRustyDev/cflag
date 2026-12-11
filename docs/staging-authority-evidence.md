# Staging operator authority evidence

The Woven `cflag/staging` rehearsal used synthetic run `faa36c1d-ab71-4b76-9ab9-117153320739`, revision 1, and Flagship key `authority-rehearsal-6b674e163466`. The publication and revocation requests used source revision `69773e9` and staging API version `5aaad980-46b3-48b7-b054-d835e06a695d`. The administrator-only audit read used revision `4da1e64` and staging API version `2888dfd9-6583-4076-bb54-59454e90c6ca`.

The human approver authorized the synthetic publication. The existing staging service identity created the draft and executed publication. Access validated both identities through the staging application. Its service-token and human Allow policies were both present during the test.

## Observed checks

- A service approval request and a publish request without approval returned 403. Draft creation replay returned the same run.
- Revoking the human approver role caused publication with the outstanding approval to return 403. After restoring the role, that old approval still returned 403. The human issued a new approval and its idempotent retry returned the same approval ID.
- The service published with the renewed approval and received a confirmed run. A retry returned the same run. A different key returned 403, a stale expected revision returned 409, and four concurrent retries returned the same confirmed response.
- Revoking the service operator role caused both run read and publication retry to return 403. Restoring the role made the confirmed run readable again. The administrator-only publication audit remained inaccessible to the service identity.
- At `2026-12-02T03:50:45Z`, the run audit contained two human approval actions, one service execution action, and one confirmed publication record. The execution record links to the renewed approval and original publication key. Independent Flagship read-back matched policy digest `7f2046073a6b97d0784cd29536654665f892dd32cebc8094ff5f2349bd34ca6f`.
- The prior pilot run and its latest report remained readable after deployment. The report's fact watermark was 14.

## Approved lifecycle transition

The same synthetic run was closed after its original enrollment window ended. Source revision `545964a` was deployed as staging API version `4ec53cac-9ed2-4f81-a82f-10e07f0375a5`. The `2026-12-02T04:02:10Z` rehearsal used the approved human approver and existing service operator.

- The service identity could not create a close approval. Revoking the human approver made its approval unusable, and regranting the role did not revive that stale approval. Revoking the service operator denied the transition. Both roles were restored after their checks.
- Two current human approvals targeted lifecycle revision 1. The operator submitted both transitions concurrently. One returned 200 and the other returned 409. Replaying the winner returned the same closed run, while a stale revision was rejected.
- The administrator audit showed exactly one `execute-close` action attributable to the service identity, linked to the winning human approval, its grant version, original policy revision and digest, and the request key. The closed lifecycle revision is 2 and the original policy revision remains 1.
- Independent Flagship read-back still matched the original confirmed digest. The earlier pilot's latest report remained readable with fact watermark 14. Locally, a pre-closure report remained identical and an acknowledged exposure replay remained deduplicated after closure and object restart.

The close transition records the end of the original enrollment window. The synthetic run and flag remain in staging. Early pause, resume, stop, and rollback are tracked in issue #26.
