# Batch posting protection: rollback and roll-forward plan

Status: proposal for owner approval (2026-12-29). Applies to DEV first, then any later environment. It
covers the account-service changes #65 (transactional ledger posting, fail-closed gate), #66 (protocol 2,
increment c1), the validation-failed state, and c2 (recovery attempts). Nothing here has been run.

The owner's rule: another image of the same change is not a rollback strategy. For each change this
document records when the database stops being safe for earlier images, and how recovery works if a
deploy fails after that point.

## 1. What earlier images do with each batch state (read from the code)

The rollback image on the DEV allowlist is `1dcceb0` (develop with #48-#61, protocol 1). How it handles
batches:

| Path in `1dcceb0` | Statuses it acts on |
|---|---|
| Queue endpoint `POST /batch-details/process/:id` | Refuses `processed`, `queued`, `processing`, `processing_in_progress`, `failed`, any batch with `processingFailedAt`, and an incomplete import. **Any other status is queued** (set to `queued`). |
| Cron claim | `queued`, without `processingFailedAt` |
| Consumer-path claim | `queued` or `processing`, without `processingFailedAt` |
| Lease recovery | `processing_in_progress` with no progress for 5 min becomes `failed` + `processingFailedAt` + reconciliation (frozen for good). |
| Delete, add payment, exclude, resolve exception | `pending` only |

So, for the rollback image:

- A batch with **`processingFailedAt`** is untouchable. It is never claimed, queued, deleted or changed.
- A **`processing_in_progress`** batch is never claimed or re-queued. If nothing advances it, it is frozen
  after 5 minutes.
- A **status it does not know**, without the marker, can be queued by one click on Process and then posted
  under protocol 1, with random docNos and no posting state.
- The image already has the outbox relay, so outbox rows a newer image leaves PENDING are still published.
  Consumers dedupe on `eventKey`.

## 2. Compatibility points

| Change deployed | Database after it | Safe for earlier images? | Condition before running an earlier image |
|---|---|---|---|
| #65 | Same collections and docNo scheme; postings are now transactional; outbox `eventKey` index created | **Yes**, at any time | None beyond the usual drain (3.1) |
| #66 (c1) | New `batchPaymentPostings` collection; `postingProtocol: 2`; docNo `batch-v2-{batch}-{payment}`; same status values | **Yes**, with drain | Drain (3.1). A protocol-2 batch still in progress is frozen by the old lease recovery. Its reason then counts 0 recorded payments, because protocol 2 keeps no `postingRefs`: finance reads the posting state instead. Protocol-2 frozen and processed batches are untouchable. |
| Validation-failed | New status `validation_failed`, no marker | **Conditionally** | Nothing of such a batch was posted, so the old image queueing it causes no duplicate posting. It does bypass the owner's "not processed as it is" rule. Before running an earlier image, freeze these batches (3.2). |
| c2 (recovery) | Interrupted protocol-2 batches waiting for a guarded retry; attempt counts | **Only after the freeze (3.2)** | A batch that has postings must never be in a status the old queue endpoint accepts (see section 4). |

**Incompatibility point.** The database becomes unsafe for earlier images when the first batch enters a
state those images would re-queue while it has, or may have, postings. With the c2 status choice
recommended in section 4, no such state exists. The only conditional case left is a `validation_failed`
batch, which has no postings by construction.

## 3. Procedures

### 3.1 Drain (before any rollback or roll-forward)

1. Confirm no batch is `processing_in_progress` (count only, by tenant).
2. If one is, wait for it to finish. If it is stuck, the lease recovery freezes it; never force it.
3. Record the counts by status before and after (counts only, no member or financial details).

### 3.2 Freeze for an earlier image (only when a rollback past the validation-failed or c2 deploy is approved)

A script shipped with c2, `scripts/batch-rollback-freeze.js`, is dry-run by default and needs `--apply` and
an owner approval. It runs with the service stopped. Each batch gets one compare-and-set:

- `validation_failed` gets `processingFailedAt` and the reason `ROLLBACK_FREEZE: validation-failed batch
  frozen before running an earlier image`. It can no longer be reset; finance creates a new batch.
- A protocol-2 batch waiting for recovery gets the marker, `requiresReconciliation`, and the reason
  `ROLLBACK_FREEZE`.
- A batch queued under a new-only status (if one is ever introduced) goes back to `queued` only when
  `findPostedTraces` is empty. Otherwise it is frozen.

The script prints counts per action and writes a receipt (counts, timestamp, image ids, no member data).
The image guard admits an image marked `approved-after-freeze` only with a receipt newer than the last
deploy of the newer image.

### 3.3 Roll forward (preferred recovery)

- Before each deploy, build and test a **fix-forward candidate**. It is the previous approved image of the
  same change line, re-tested against the database state the new change creates.
  - For #66 that is the #65 image (compatible, section 2).
  - For c2 it is the #66 + validation-failed image plus the freeze, or a c2 patch.
- If the new image fails its post-deploy checks:
  1. Stop financial processing. The ledger gate refusing (503) is the fail-closed default; no batch is
     claimed while it refuses.
  2. Deploy the fix-forward candidate through the guarded `deploy2.sh`.
  3. Run the reconciliation check (`checkBatchPostingIntegrity`) on every batch touched since the deploy.
- Never edit the database by hand to "undo" a change. Never delete posting states, ledger entries or
  outbox rows.

### 3.4 If a deploy fails after the incompatibility point and roll-forward is not possible

1. Processing stays closed. Stop the service if needed; the cron and consumer are in-process.
2. Run the drain check (3.1) and the freeze dry run (3.2). Report the counts to the owner.
3. With owner approval: freeze `--apply`, then the earlier image through the guard (receipt required).
4. Finance reviews every frozen batch from its posting state and ledger entries. Nothing is reversed
   automatically.

## 4. Finding: the approved queue-fence status names would weaken rollback safety

Design 2.13 (C3c) proposes `queued_v2` / `processing_v2`, values no earlier code reads or writes. The
reading behind it covered the old claim filters (`queued`, `processing`) only. The old **queue endpoint**
queues any status it does not recognise (section 1).

| Status | Under the rollback image |
|---|---|
| `processing_v2` (in flight, payments posted) | One click on Process sets it to `queued`; the old cron then posts every payment again under random docNos. **Duplicate postings.** |
| `processing_in_progress` + `postingProtocol: 2` | Refused by the queue endpoint, never claimed, frozen by the old lease recovery. **Safe.** |
| `queued_v2` (nothing posted yet) | Ignored by the old cron; a Process click re-queues it as `queued` and the old image posts it once under protocol 1. No duplicate. |

Recommendation:

- Keep `processing_in_progress` for protocol-2 batches in flight and for those waiting for a guarded
  recovery attempt.
- Mark them as protocol 2 with `postingProtocol`, plus c2's `recoveryAttempts` / `recoveryNotBefore`.
- Never move a batch that has, or may have, postings into `queued` or into any status the old queue
  endpoint accepts.
- `queued_v2` adds little: a batch in it has no postings. It would also need a status mapping in every API
  response, event and CRM filter. So it is optional, and not proposed unless the owner wants new-protocol
  queued batches hidden from old workers as well.

Owner decision requested: accept this replacement of 2.13's `processing_v2`, or keep the literal design
together with the mandatory freeze (3.2) before any earlier image runs.

## 5. Image allowlist changes (DEV, each with its deploy and owner approval)

| At deploy of | Approved for rollback | Retired |
|---|---|---|
| #65 | the #65 image; `1dcceb0` stays approved | none |
| #66 | the #66 image; #65 and `1dcceb0` as `approved-drain` (drain check first) | images before `1dcceb0`, unchanged |
| validation-failed | its image; #66, #65 and `1dcceb0` as `approved-after-freeze` | none |
| c2 | its image; earlier images only `approved-after-freeze` with a receipt | any image not on the list (guard default) |

The guard (`image-guard.sh`) learns the two new statuses, `approved-drain` and `approved-after-freeze`.
That is a VM change; it is proposed with the #66 deploy request, not made now.

## 6. Checks after each deploy (DEV, look-only plus counts)

- Ledger gate state ready: the startup log line and the `ledgerIntegrityState` health field.
- Batch counts by status before and after the deploy (no member data).
- No batch in a status the running image does not know.
- Outbox rows PENDING older than 5 minutes: 0 (the relay is working).
- For every protocol-2 batch: posting states equal ledger entries under its prefix
  (`checkBatchPostingIntegrity`).
