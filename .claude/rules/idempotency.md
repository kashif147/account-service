# Idempotency

In-memory cache (5-minute TTL), applied via the `idempotency()` middleware using the
`Idempotency-Key` header (8–128 chars). The cache key is the trusted tenant + user + method/route +
`Idempotency-Key` (never the raw client key alone), only 2xx responses are cached (replayed with
their original status), and nothing is cached when the request has no trusted tenant — so the
middleware must stay mounted after the auth middleware. There is no HTTP endpoint to clear it.

Two separate header names carry idempotency data through this codebase — check which one a given
code path actually reads before assuming the other one applies:

- `context`/`forwardedInternalContext` middleware reads `x-idempotency-key` into `req.ctx`.
- The `idempotency()` middleware reads `Idempotency-Key` (no `x-` prefix, different casing).

Sending the wrong header name for a given endpoint means idempotency silently doesn't apply — there
is no error, the request just gets processed as if no key were sent.

## Persistent idempotency keys (Manual Payment Entry, P0 fix 2026-12-28)

`POST /batch-details/add-profile/:id` does **not** use the in-memory middleware above. It requires
`idempotencyKey` in the JSON body (the gateway's CORS allow-list does not include an
`Idempotency-Key` header): 8-128 of `[A-Za-z0-9._:-]`, else 400 `IDEMPOTENCY_KEY_REQUIRED`. The key is
claimed in `idempotencyRecords` (`models/idempotencyRecord.model.js`, unique
`{tenantId, scope, key}`, no TTL, index created explicitly in `config/db.js` because `autoIndex` is
off in production) with the request's fingerprint (batch, membership number, amountCents), and stored
on the batch payment (`batchPayments[].idempotencyKey`). The payment is pushed with one conditional
update (`"batchPayments.idempotencyKey": {$ne: key}`), so a retry, double click or concurrent
duplicate adds at most one entry (200, `replayed: true` on repeats); the same key with other details
is 409 `IDEMPOTENCY_KEY_REUSED`; a new key is a new payment even with identical details. The 409
carries `keyOutcome` {applied, released, batchDetailId, membershipNumber, amountCents}: what the key
was first used for and whether that payment was added (P0 key retention, 2026-12-28: the CRM keeps
an uncertain key until a response establishes that key's own outcome). Each claim carries a
`claimId` (same-details retries continue it). A claim whose payment was never added (`pending`, no
entry with the key) and untouched for `ADD_PROFILE_KEY_RELEASE_MS` (2 min) is RELEASED when other
details arrive: the key is retired for good (any later use, the original details too, is 409
`released`), never handed to other details. Completion (`pending`/`completed` -> `completed`) and
release (`pending` -> `released`) are compare-and-set on status + claimId, so exactly one wins; a
request that was only slow and pushes its payment after the release fails its completion and pulls
the payment back out (`$pull` by key) before answering 409. A completed key is never released.
Recovery visibility (Option B, 2026-12-29): new Manual Payment entries carry `addedAt` and `addedBy`
(user id); `GET /batch-details/:id/recent-manual-payments?limit=` (CRM + `accounts.journals:read`,
tenant-scoped) lists a batch's Manual Payment entries newest first (member, amountCents, when, by whom,
`addedByMe`; never the key), and `GET /batch-details?mine=1&summary=1` lists the caller's own batches
without their payment rows (Create Batch Payment's recent batches).
Only a batch that is still pending takes a payment (`PENDING_BATCH`: case-insensitive "pending", or
no status), checked in the push's own filter; a queued, processing or processed batch answers 409
`BATCH_NOT_PENDING` and retires this request's own claim (`keyOutcome.released`, definitive for the
CRM), while a same-key retry of a payment added before the batch moved on is still a replay.
Possible duplicates (Option C, 2026-12-29): a NEW key whose payment matches another Manual Payment
entry of the same batch (same member and amountCents) is answered 409 `POSSIBLE_DUPLICATE` with
`possibleDuplicate` {kind, count, membershipNumber, amountCents, addedAt, addedBy, addedByMe}; nothing
is added and the key is not claimed. `confirmPossibleDuplicate: true` adds it (a warning, never a
refusal). A known key is answered by its record first (replay / 409), never warned; file rows are not
compared. Two concurrent unconfirmed identical submissions with different keys can both pass the check
(advisory only).
Remaining window: such a pulled payment exists for the milliseconds between its push and its pull. The HTTP
server listens before `connectDB` ends, so the handler fails closed: until the unique index is
confirmed (`ensureIdempotencyIndexes()`, also retried on demand) it returns 503
`IDEMPOTENCY_STORE_UNAVAILABLE` before claiming or writing anything. Matrix:
`src/tests/manualPaymentDuplicate.test.mjs` and `manualPaymentIdempotencyGate.test.mjs` (real router,
throwaway mongod).

## Batch creation (Create Batch Payment, P0 fix 2026-12-28)

`POST /batch-details` and the legacy `/api/create-batch` (same `createBatchDetail` handler, multipart)
require `idempotencyKey` as a multipart **body** field (never read from the query string; 400
`IDEMPOTENCY_KEY_REQUIRED` otherwise). The batch itself stores the key and
`idempotencyFingerprint` (sha256 of the resolved fields and the uploaded file's content);
`batchdetails` has a partial unique index `{tenantId, idempotencyKey}` for string keys
(`tenant_idempotencyKey_unique`), so batches created before the fix are unaffected. It is created
explicitly in `config/db.js` and the handler answers 503 `IDEMPOTENCY_STORE_UNAVAILABLE` until it is
confirmed. The key is checked before any side effect (Azure blob upload, create): a repeat with the
same request returns the existing batch (200, `replayed: true`) without importing the file again; the
same key with any other field, file or no file, or a deleted batch's key, is 409
`IDEMPOTENCY_KEY_REUSED` (with `keyOutcome` {applied: true, batchId, referenceNumber, type, isDeleted,
fileImportStatus}); a concurrent duplicate loses on the unique index and is answered as a
repeat (its uploaded blob, if any, is left unused and logged). A batch created with a file carries
`fileImportStatus` ("importing" until the import ends, then "completed" / "failed") and
`fileImportStartedAt`. A repeat reports success (200 replayed) only when there is no file or the
import completed. A running import (under `BATCH_IMPORT_STALE_MS`, 10 min) is 503
`BATCH_IMPORT_IN_PROGRESS`; a failed or stopped (stale) one is claimed by one conditional update and
run again with the repeat's file (the same file: the fingerprint includes it), reported as 200 with
`fileImportResumed: true` or 502 `BATCH_IMPORT_FAILED`; a batch no longer pending is 409
`BATCH_IMPORT_INCOMPLETE`. Manual Payment Entry payments (entries with an `idempotencyKey`) are not
file rows: `processBatchDetailWithBuffer` replaces only the imported rows and keeps them, so a re-run
never drops one. Conversely
`add-profile` does not push onto a batch whose import is running (503 `BATCH_IMPORT_IN_PROGRESS`;
an import stopped longer than `BATCH_IMPORT_STALE_MS` no longer blocks it). The blob re-import
`processBatchDetail` in `batch.payment.process.service.js` has no caller and does not set the
status. The import replaces the batch's payments and exceptions as a whole, so a
re-run cannot duplicate imported rows; ledger entries are only posted when the batch is processed.
The first request's own answer for a failed import is 201 with `code: "BATCH_IMPORT_FAILED"` and
`data.fileImportStatus: "failed"` (the CRM keeps the key, so submitting again re-runs the import).
A batch whose import is `importing` or `failed` is never queued for processing
(`POST /batch-details/process/:id`: 409 `BATCH_IMPORT_INCOMPLETE`, also checked in the queue
update's filter); batches created before the fix carry no status and are unaffected. Queueing is also a
compare-and-set on the `batchStatus` the request read (P0, 2026-12-29): batch GL posting has no
per-payment duplicate guard (random `docNo`), so of concurrent process requests only one queues, and a
request overtaken by the job (claimed or processed since its read) gets 400 `BATCH_ALREADY_QUEUED`
and queues nothing. Containment (P0, owner 2026-12-29; NOT the permanent fix): a batch whose
processing failed is never processed again. Batch postings carry no per-payment key and no batch id, and
the progress count is written only after each chunk, so whether a payment posted cannot be established:
`POST /batch-details/process/:id` answers 409 `BATCH_PROCESSING_FAILED` for status "failed" (any case)
or the permanent `processingFailedAt` marker (set by the job when it fails after posting began, never
cleared), the queue update's filter also requires no marker, and both job paths exclude a marked
batch: the cron's claim (`queued` -> `processing_in_progress`) and its `alreadyClaimed` load, and the
consumer path's claim. Nothing is reversed, deleted or corrected; finance reviews such a batch's ledger entries. Interrupted processing
(P0 containment, 2026-12-29; `services/batch.recovery.service.js`): every claim carries its own
`processingClaimId`, and every worker write (posting start, per-payment progress, chunk counts, the
final `processed`, the `failed` writes) is conditional on it. Write-ahead: before each payment is posted,
the worker records its reference (row, member, amount and the docNo it will be posted under) in
`postingRefs` and bumps `processingProgressAt`, in one update conditional on the claim; if that update
matches nothing (the batch was classified) it stops before posting. So every ledger entry of a batch has
its docNo on the batch, even after a crash between the ledger write and anything after it. A batch
`processing_in_progress` with no progress for longer than `BATCH_PROCESS_LEASE_MS` (default 5 min, read
at call time; legacy rows judged by `processingStartedAt`) is classified at the top of every cron tick by
a compare-and-set on the claim and progress it was read with: `failed` + marker + `requiresReconciliation`
+ `processingInterruptedAt` + a reason (posting started or not; payments recorded, and how many of those
docNos are in the ledger), an error log with `alert: "BATCH_PROCESSING_INTERRUPTED"` and a
`batch.process.completed.v1` (failed, interrupted). It is never resumed. A worker still alive stops at its
next write; at most the payment it was already posting lands (recorded). The cron no longer waits behind a
classified batch. A failed or marked batch also refuses `exclude-payments` and `resolve-exception` (409). `resolve-exception` (P0, owner 2026-12-29) moves its exception rows with ONE conditional update (push the new payments, pull exactly those exception `_id`s), applied only while the batch is pending (`PENDING_BATCH`), has no failure marker, is not importing, and still holds those exceptions: a queued, processing or processed batch is 409 `BATCH_NOT_PENDING` (also when it moved on between the read and the write), an import in progress 503 `BATCH_IMPORT_IN_PROGRESS`, an exception already moved by a concurrent request 409 `BATCH_EXCEPTION_CHANGED`; nothing is changed in any of these.
Limits: the alert is a log line and an event (no monitoring system exists in this service). Ledger
transaction (permanent fix, part b; every posting path): `postBalancedJournal` writes the GL entry, its
member-balance roll-up and its `journal.created.v1` event (outbox, `eventKey`
`journal.created:{tenantId}:{docNo}`, published by the relay) in ONE multi-document transaction
(`withLedgerTransaction`), so a crash leaves all or none, and a broker failure no longer fails a posting
(the event waits PENDING). A concurrent posting of the same docNo or an uncertain commit outcome is
answered by reading the entry back, never by posting again. Without transaction support (a standalone
mongod) posting is refused, 503 `LEDGER_TRANSACTIONS_UNAVAILABLE`, nothing written. The two refund
re-link functions move their lines and both roll-ups in one transaction, only if the entry is unchanged.
Fail-closed gate (design 2.14, `services/ledgerIntegrityGate.service.js`): every ledger transaction
(`withLedgerTransaction`) and every batch claim (cron and consumer path) first confirms, from the server's
index list, the unique `{tenantId, docNo}` GL index, the unique balance key and the outbox `eventKey` index
(the last is created there; the GL and balance indexes are only verified, they belong to the ledger-tenancy
migration because `autoIndex` is off in production), and that a transaction runs. Until then posting is 503
`LEDGER_INTEGRITY_UNCONFIRMED` (or `LEDGER_TRANSACTIONS_UNAVAILABLE`), nothing written, and no batch is
claimed (a queued batch stays queued); re-checked on demand every `LEDGER_GATE_RECHECK_MS` (15 s).
Matrix: `src/tests/ledgerIntegrityGate.test.mjs`. Entries written before this change: detection only. Matrix: `src/tests/ledgerTransaction.test.mjs`,
`ledgerTransactionStandalone.test.mjs`; every throwaway test mongod is a single-node replica set
(`scripts/test/replset-mongod.mjs`). Protocol 2 (increment c1, `services/batch.posting.v2.service.js`): every batch the job starts is processed
under `postingProtocol: 2` (a batch whose posting began under the old protocol is not continued: failed +
reconciliation). Each payment is ONE transaction: the claim fence first (conditional write on the batch:
claim id + protocol, so a revoked or taken-over worker commits nothing), then its durable posting state in
`batchPaymentPostings` (unique `{tenantId, postingKey}` `bp:v2:{batchDetailId}:{paymentId}` and
`{tenantId, batchDetailId, paymentId}`, created by the ledger gate), the GL entry under the deterministic
docNo `batch-v2-{batchDetailId}-{paymentId}`, its roll-up and its event; the credit allocation is read inside
it. A payment with a posting state is never posted again (replay); a GL entry under its docNo without one is
an integrity failure. Only the row's own validation refusals are row failures (`rejected`, durable); a ledger refusal (e.g. an
unknown account: batch-wide) stops the batch as `BATCH_POSTING_REFUSED`. Claim loss stops the
run; integrity failures and ledger refusals freeze the batch (failed + marker + reconciliation), never counted
as failed rows. Guarded recovery (increment c2, `services/batch.guardedRecovery.service.js`): a recoverable
interruption of a protocol-2 batch (no progress past the lease, transactions unavailable, an unresolved commit,
a graceful shutdown, any other error) is not frozen: the batch STAYS `processing_in_progress` (refused by every
earlier image's queue endpoint and claimed by none of their workers; their lease recovery freezes it) with a
`recovery-` claim (the old worker is fenced out), `recoveryState: "pending"`, `recoveryAttempts` (persisted),
`recoveryNotBefore` (2 / 10 / 30 min, `BATCH_RECOVERY_DELAYS_MS`) and `recoveryHistory`. Before scheduling it is
reconciled (`checkBatchPostingIntegrity`): an inconsistency freezes it at once, an unreadable check changes
nothing. A due retry is claimed first by the cron (one compare-and-set, `recoveryState: "resuming"`), runs the
same job (posted payments replay by their key) and clears the recovery state when processed. A fourth
interruption freezes it (`BATCH_RECOVERY_EXHAUSTED`, completion event status failed: finance notified). A batch
waiting for its retry does not hold the queue. Legacy (protocol 1) and failed batches are never resumed. Matrix: `src/tests/batchGuardedRecovery.test.mjs`, crash points in `batchCreateDuplicate.test.mjs`
(each crash point now resumes and completes with every payment once).
SIGTERM / SIGINT run ONE shutdown coordinator (`services/shutdown.coordinator.js`, registered only in
`bin/account-service.js`): stop accepting, stop schedulers (the running batch stops at its next payment boundary and
gets a retry; the consumer path claims nothing, `BATCH_SHUTDOWN_DEFERRED`), drain (batch runs, batch write requests,
DD prepare tick, HTTP requests; `SHUTDOWN_DRAIN_TIMEOUT_MS`, default 5 s, inside Docker's 10 s grace period; an image
built from the repository's Dockerfile stopped in 0 s with `npm start` as PID 1, a simulation image took about 4 s),
relay, broker, database, exit 0 / 1 (timeout).
Batch maintenance lock (2026-12-30, `services/batch.maintenance.service.js`, `scripts/batch-maintenance.js`,
docs/design/BATCH_MAINTENANCE_LOCK.md): a guard document (`batchMaintenanceGuards`, absent = open, unreadable = not
open) with `begin` (open -> draining), `lock` (needs every acknowledging instance `running: false` or
`--service-down-confirmed`, AND no progress inside the lease / import in progress in the database; stamps every
batch `maintenanceLockId`) and `release` (a locked guard only after `reconcile --apply` recorded a reconciliation
newer than every other guard change: passing, or failing with `--findings-reviewed-by` and the exact
`--findings-digest`; then unstamp, then open; proposal B, `services/batch.releaseReconciliation.service.js`). Every
applied step writes a write-once, counts-only receipt (`--receipt` / `$BATCH_MAINTENANCE_RECEIPT_DIR`). At a payment
boundary an unreadable guard is read again up to twice (about 1 s, `BATCH_GUARD_REREAD_DELAYS_MS`) before the batch
stops. Creation, queueing and every claim are guarded
entries (one transaction whose first write is a conditional upsert of the guard), so none commits after `begin`;
every BatchDetail write carries `maintenanceLockId: null` in its filter (schema middleware; `bulkWrite` /
`insertMany` refused; a new batch only inside the guard: tests seed through `helpers/seedBatchDetail.mjs`). Write
routes answer 503 `BATCH_MAINTENANCE` (wrapper `batchWriteRoute`, also counts in-flight writes for the
acknowledgement, from before its guard read); a handler reached past that check on a stamped batch answers the
same and changes no batch. Without transaction support creation and queueing are 503 `BATCH_TRANSACTIONS_UNAVAILABLE`. Uncertain commits: creation reconciled by idempotency key, queueing by `queueRequestId`, claims by
claim id (503 / code `BATCH_OUTCOME_UNCERTAIN` when not found). Queued batches are never moved back to pending automatically: only
`batch-maintenance.js requeue-queued` (proposal A, while locked under its lock id, only when `findPostedTraces` finds
nothing, compare-and-set, audited in `maintenanceRequeues[]`; a batch with traces or an unreadable check stays queued,
exit 4), and the freeze refuses while any batch is queued.
Matrix: `src/tests/batchMaintenanceLock.test.mjs` (incl. real SIGTERM to the real entry point). The rollback image
does not know the lock: after A it finds no queued batch, but it still queues and processes new work submitted to
it (tested) unless the legacy fence is installed: `batch-maintenance.js fence-legacy` / `unfence-legacy` (a `collMod`
validator on `batchdetails`, a DATABASE CONFIGURATION CHANGE needing its own approval; only while locked, never by
the service; every write must carry the lock's stamp and no queued / processing / in-progress status; deletes are
not validated). `release` refuses while any validator is installed.
Rollback: docs/design/BATCH_POSTING_ROLLBACK_PLAN.md; before running an earlier image, `scripts/batch-rollback-freeze.js` (dry run by default; `--apply --expect-db --lock-id --from-image --to-image`, service stopped; `--apply` is refused unless batch maintenance is locked under that `--lock-id`, and its writes go through the raw driver with the lock's stamp in each filter; refuses while an old-protocol batch is in progress) freezes validation-failed batches (marker) and protocol-2 batches in progress (failed + marker + reconciliation) and writes a counts-only receipt. Races: it refuses (nothing changed) while a batch has progress inside the lease (not waiting for a retry) or while any write reaches `batchdetails` / `batchPaymentPostings` during a quiet window (`--quiet-ms`, default 90 s, at least two cron intervals); after the freeze a second window: any write makes the run incomplete (exit 4, no receipt). It connects without `connectDB`, so it creates no index or collection. `scripts/test/rollback-image-isolated.sh` (prepared; needs owner approval to run) runs the same matrix inside the exact deployed image on an internal docker network with a throwaway replica set. A recovery state without the protocol marker is never retried and is frozen by the lease recovery like a legacy batch. Matrix: `src/tests/batchRollbackCompat.test.mjs` runs the rollback image's own code (1dcceb0, tree checked) in a child process against those states. An uncertain commit
is resolved by the posting key. Counts come from the posting state; `processed` only when posted + rejected =
payments and the batch reconciles with the ledger (`checkBatchPostingIntegrity`, also run before posting).
Payment ids must be present and distinct. Validation-failed (owner 2026-12-29,
`services/batch.validation.service.js`): a batch refused BEFORE posting starts (ids invalid, or no payments
reaching the job) gets status `validation_failed` (`validationFailedAt`, `validationFailureCode`, reason in
`processingFailureReason`), never the permanent `processingFailedAt` marker or `requiresReconciliation`, and
only after `findPostedTraces` positively finds nothing (no posting state, no `batch-v2-{id}-` GL entry, no
old-protocol GL entry carrying its reference, posting never started; a read failure or a finding stops it as
an integrity failure instead). Its `batch.process.completed.v1` keeps `status: "failed"` (notification-service
treats anything else as completed) with `batchStatus: "validation_failed"` and the code. It is never returned
to pending automatically: `POST /batch-details/reset-validation/:id {reason}` (CRM + `accounts.journals:create`
+ finance write) re-runs those checks on primary reads with the ledger gate ready and resets it to `pending`
(`postingProtocol` cleared, `validationResets[]` history) in one compare-and-set; gate not ready or a check
unreadable -> 503, nothing changed; traces found -> frozen (failed + marker + reconciliation), 409
`BATCH_INTEGRITY_FAILURE`. The queue endpoint refuses it (409 `BATCH_VALIDATION_FAILED`) and now queues only a
pending batch (409 `BATCH_NOT_PENDING` for any status it does not know). Matrix:
`src/tests/batchValidationFailed.test.mjs`. A batch with
old-protocol ledger entries carrying its reference (random `batch-` docNo; the GL stores no batch id) is not
continued; the legacy `processing` status is never claimed. `BATCH_PROCESS_LEASE_MS` must stay above the
server's transaction lifetime limit (60 s): a dead worker's open transaction holds the batch document until
the server aborts it. No `postingRefs`
for protocol 2. The old random-docNo `runProcessBatchPayments` is removed. Matrix:
`src/tests/batchPostingProtocol2.test.mjs`, crash points in `batchCreateDuplicate.test.mjs`. Still open:
reconciliation view,
persistent alerts (docs/design/BATCH_POSTING_PERMANENT_FIX.md). Possible duplicate batch (Option
C, 2026-12-29): with a new key, a non-deleted batch of the tenant with the same type, reference number
(trimmed, case-insensitive), batch date and payment date (never one with this request's own key) gives
409 `POSSIBLE_DUPLICATE` {kind: "batch", batchId, referenceNumber, type, batchStatus, createdAt,
createdBy, createdByMe} before any side effect; the multipart field `confirmPossibleDuplicate=true`
creates it. Recovery: the
creating request again (same tab), or delete the pending batch and create it again. Matrix:
`src/tests/batchCreateDuplicate.test.mjs` and `manualPaymentIdempotencyGate.test.mjs`.
