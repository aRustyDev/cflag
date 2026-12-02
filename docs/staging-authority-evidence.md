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

The synthetic run and flag remain in staging. Pause, resume, stop, and rollback transitions are not available in this candidate, so the conflicting lifecycle-transition scenario in issue #25 remains unverified. The hosted tests cover publication and authority changes.
