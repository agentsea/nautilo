# Proposed retirement of Memory reviews held for disabled owners

Disabling an account withdraws access to its source messages. An unreviewed turn can then stay blocked indefinitely. This proposal gives an administrator a way to close that work without reading the messages, calling a model or claiming review coverage. It covers Memory reviews only.

## Operator workflow

Keep ordinary recovery on the existing **Recover all memory** button. Offer **Retire reviews held for disabled owners** as a separate action with a preview. Show the eligible turn and scope counts, any pending billing or publication, and the effect of restoring an account. Show only metadata available to the authorized administrator. Confirming a preview binds the action to the exact candidate set.

## Eligibility and commit

1. Verify from source identifiers and account metadata that every original message exists and every source owner is currently disabled. Mixed ownership, a missing source, a changed input or an unresolved ownership chain keeps the turn on hold.
2. Verify the exact turn generation, attempt, input commitment and disablement version. An active lease, pending effect, uncertain provider outcome or incomplete publication keeps the work on hold until its own reconciliation finishes.
3. In one transaction, lock the turn and relevant authority rows and recheck those conditions. A stale preview returns an updated count and requires a fresh decision. Concurrent confirmations of an already committed retirement return the original receipt.
4. Record the operator, timestamp, reason, policy version, turn generation, source-set commitment and disablement versions in the restricted audit trail. The transition preserves existing messages, review effects, billing and coverage under their ordinary retention rules.

## Data and authorization

Store a retirement receipt separately from a successful review receipt. Give each turn generation at most one retirement receipt. Store a bounded preview with an opaque ID, the acting administrator, its expiration and the exact candidate generations. Verify the server permission for retiring Memory work at preview and confirmation. A successful request to recover Memory grants no retirement permission.

The account row currently stores `disabled_at`. Add a monotonic account-state revision, incremented in the existing enable and disable transactions, so an enable followed by another disable invalidates an old preview even if timestamps coincide. Build the source-set commitment from the original message IDs, authoritative revision metadata and source-owner identities. A turn whose exact original membership or revisions cannot be established from metadata stays on hold. Keep message bodies and the account's free-text disable reason out of previews, receipts and logs.

## Scheduling and status

The scheduler stops claiming the retired generation. It can select a later eligible turn in the same scope once it proves that the new input excludes the retired messages. The dashboard reports a separate **Retired for disabled owner** count. Retiring work creates no Memory, coverage receipt or successful-review count.

Re-enabling an account preserves the retirement receipt. A later explicit recovery may create a fresh generation after checking current sources, ownership, access and funding. An old authorization cannot pay for the new generation. During rollout, gate retirement on scheduler support so older workers cannot reclaim retired turns.

## Acceptance tests

- Retire two eligible turns with all owners disabled. Assert zero source-body reads, provider calls and embedding calls. Verify the Memory store, coverage and billing ledger before and after.
- Race preview and commit with re-enablement, source edits or deletions, worker claims and two concurrent administrators. Only a still-eligible generation can acquire a retirement receipt, and it can acquire at most one.
- Keep mixed-owner, missing-owner, unresolved-payment and pending-publication turns visible. A later eligible turn in the same scope can complete without including any retired source.
- Restore an owner, run recovery explicitly and verify that fresh evidence and funding are required. Assert one publication at most, no duplicate charge and no retroactive coverage.
- Verify dashboard counts and audit access through the API and Workbench. Test a deployment with an older worker present and prove the rollout gate prevents an incompatible claim.
- Deny a preview or confirmation without the required permission. Reject expired previews and previews issued to another administrator. Enabling and disabling the same owner between preview and confirmation invalidates the preview even when both operations share a timestamp.
