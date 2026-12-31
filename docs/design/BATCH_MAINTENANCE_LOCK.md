# Batch maintenance lock and single shutdown coordinator

Status: implemented on a review branch (stacked on the guarded-recovery PR). Not deployed. The owner's direction of
2026-12-31 for proposals A-D (design guidance, not implementation, merge or deployment approval) is prepared as
separate review PRs stacked on this one: A (section 7), the legacy fence (section 7b), B (section 8), C (section 9),
D (finding 6.1). Each section describes what its own PR adds; none of it is in effect without that PR.

**Not met by this change (owner requirement, 2026-12-30): "the legacy service cannot receive new processing work
during rollback".** The rollback image (1dcceb0) does not know the guard or the stamp: under the lock it still claims
and processes a queued batch (proven by `batchRollbackCompat.test.mjs`, "the lock does not stop the rollback
image"). Closing it needs a rule for queued batches before a rollback: proposal A (section 7, implemented in its own
PR) covers queued batches; work submitted through the rollback image itself is refused by the legacy fence (section 7b,
its own PR, a database configuration change).

Owner requirements (2026-12-30): the rollback procedure must enforce quiescence. Batch creation and queueing are
prevented atomically during maintenance, including requests already in flight. Every relevant worker and write path
respects the fence. Uncertain commit outcomes are reconciled, never assumed. Crashes and concurrent requests are
tested at every transition. One shutdown coordinator, tested with a real SIGTERM. No automatic move of queued batches
back to pending. No gateway change. No change to running container settings.

## 1. Mechanism

| Layer | What it does | What it closes |
|---|---|---|
| Guard document (`batchMaintenanceGuards`, `_id: "batch-processing"`) | `state`: `open` / `draining` / `locked`, `lockId`, `version`, `entrySeq`, per-instance `acks`, `history` | lives in the database: holds across restarts |
| Guarded entries (`withBatchEntryGuard`) | creation, queueing, the cron's two claims and the consumer path's claim run in one transaction whose first write is a conditional upsert of the guard (`state: "open"`) | a transition writes the same document, so the database orders them: an entry commits before the transition, or not at all. A request already in flight cannot commit after maintenance began |
| Cooperative drain | while not open: write routes answer 503 `BATCH_MAINTENANCE`; the cron classifies and claims nothing and acknowledges; the consumer path claims nothing; a running batch stops at its next payment boundary (no transaction open) and gets a guarded retry | positive evidence that processing stopped: each instance acknowledges `running: false` only when no batch run and no batch write request of it is in flight |
| Stamp (`batchdetails.maintenanceLockId`) | locking stamps every batch; every write of the model carries `maintenanceLockId: null` in its own filter (query middleware; `save()` through `$where`) | a worker or request that never saw the drain cannot change a stamped batch. The posting fence that opens each payment's transaction is such a write, so no payment can post |

Absent guard = open (no maintenance was ever begun). The guard is created by `begin` or by the first guarded entry,
never at startup. An unreadable guard is **not** open: everything fails closed.

Lock evidence, all required: (a) an acknowledgement from every instance that acknowledged, at least one, all with
`running: false`, or `--service-down-confirmed`; and in both cases (b) no batch with progress inside the lease (not
waiting for a retry) and no file import started inside the import window, read from the database itself.

## 2. Transitions (implemented)

| From | To | Step (`scripts/batch-maintenance.js`) | Atomicity | Re-run after a lost outcome |
|---|---|---|---|---|
| open / absent | draining | `begin --lock-id` | one conditional upsert; concurrent begins: exactly one wins | same lock id: ok, unchanged |
| draining | locked | `lock --lock-id` | evidence checked, then stamp all (raw driver), then a conditional update of the state | resumes: completes a partial stamp, idempotent once locked |
| draining / locked | open | `release --lock-id` | unstamp first, then a conditional update to open | a crash between the two leaves it closed; re-run opens it. Another lock id is refused |

Not allowed: locked -> draining, a release by another lock id, any step without `--apply --expect-db`.

## 3. Write paths (all fenced, each tested)

- **Model level, every API.** `updateOne`, `updateMany`, `findOneAndUpdate`, `findByIdAndUpdate`, `findOneAndReplace`,
  `replaceOne`, `findOneAndDelete`, `deleteOne`, `deleteMany`, document `updateOne` / `deleteOne`, and `save()` of a
  modified document all apply nothing to a stamped batch, and the same calls apply to an unstamped one.
- **Refused paths.** `bulkWrite` and `insertMany` are refused outright, and so is `create` / `save()` of a new batch
  outside the guard.
- **Routes.** Create (both routes), queue, add-profile, exclude, resolve, reset-validation and delete answer 503
  `BATCH_MAINTENANCE` and change nothing. A request that passed the route check before the lock gets 503 from the
  no-match path, not a misleading status.
- **Workers.** The cron (classification and both claims), the consumer path, a running batch (boundary stop), and a
  stale `alreadyClaimed` worker on a stamped batch all post nothing.
- **Restore on a failed blob delete.** The delete route's compensating raw `insertOne` restores the document with the
  current lock's stamp when maintenance began meanwhile.
- **Raw driver.** The raw driver (`BatchDetail.collection`) is used only by the maintenance procedure, the freeze
  script and that restore.
- **The rollback freeze runs only under the lock.** `scripts/batch-rollback-freeze.js --apply` requires
  `--lock-id` with the guard locked under that id. Otherwise it is refused before anything is read or changed. It
  writes through the raw driver with the stamp in each filter. Its quiet windows remain, for a writer that does not
  know the lock (the rollback image, a script). Writes by the current code during the windows match nothing, and
  its creations are refused (tested).
- **A request already past the route check before the lock** answers 503 `BATCH_MAINTENANCE` from every handler
  and changes no batch. Tested on each handler directly: create, queue, add-profile, exclude, resolve,
  reset-validation and delete. Two residues outside `batchdetails` are possible: add-profile's idempotency claim (a
  retry after the release continues it) and, for create with a file, the uploaded blob (left unused and logged, as
  for a concurrent duplicate).
- **The acknowledgement cannot miss a request.** A write request is counted before it reads the guard, so a request
  whose read returned "open" just before `begin` is reported as running (tested with a paused guard read).
- **No transactions:** without transaction support (a standalone mongod) creation and queueing are refused with 503
  `BATCH_TRANSACTIONS_UNAVAILABLE`, and nothing is written (tested). Claims are refused earlier by the ledger
  integrity gate (`LEDGER_TRANSACTIONS_UNAVAILABLE`).

## Operator procedure for a rollback (with the freeze)

1. `node scripts/batch-maintenance.js begin --apply --expect-db=<db> --lock-id=<id> --by=<who> --reason=<why>`
2. Stop the service (or wait until every instance acknowledges `running: false`), then
   `node scripts/batch-maintenance.js lock --apply --expect-db=<db> --lock-id=<id> --by=<who>`
   (with `--service-down-confirmed` when the service is down and cannot acknowledge).
3. `node scripts/batch-maintenance.js requeue-queued --expect-db=<db> --lock-id=<id>` (dry run, counts to the
   owner), then with approval the same with `--apply --by=<who> --reason=<why>` (section 7). Every queued batch must
   be returned (exit 0) before step 4: the freeze refuses while one is queued.
4. `node scripts/batch-rollback-freeze.js` (dry run, counts to the owner), then with approval
   `node scripts/batch-rollback-freeze.js --apply --expect-db=<db> --lock-id=<id> --from-image=<id> --to-image=<id>`.
5. With its own approval, `node scripts/batch-maintenance.js fence-legacy --expect-db=<db> --lock-id=<id>` (dry
   run), then `--apply` (section 7b, a database configuration change).
6. Run the earlier image. It does not know the lock; with the fence it creates, queues and claims nothing. Without the
   fence it still queues and processes work submitted to it (section 7, "not covered").
7. Roll forward: start the current image, `unfence-legacy --apply`, `reconcile --apply` (section 8; findings go
   to finance), then `node scripts/batch-maintenance.js release --apply --expect-db=<db> --lock-id=<id> --by=<who>`
   (with `--findings-reviewed-by` and `--findings-digest` when the reconciliation found something). Until the release
   the current code answers 503 on every batch write.

`docs/design/BATCH_POSTING_ROLLBACK_PLAN.md` (on develop, not yet on this branch's base) still describes steps 3.1-3.2
without the lock. It is updated to this procedure when this branch is brought up to date with develop.

## 4. Uncertain commit outcomes

The driver retries an unknown commit result itself. When it still escapes, nothing is assumed:

- **Creation** is reconciled by its idempotency key. If the batch is found, the request is answered as a repeat.
  If it is not found, the answer is 503 `BATCH_OUTCOME_UNCERTAIN`, and the same request (same key) creates the batch
  at most once.
- **Queueing** is reconciled by its per-request `queueRequestId` (new field). If the token is found, the answer is
  202. If not, 503 `BATCH_OUTCOME_UNCERTAIN`, and the batch stays as it was.
- **Claims** (cron and consumer) are reconciled by the claim id. If the claim is found, the run proceeds. If not,
  nothing is claimed and no completion event is sent. A claim that landed after all is recovered by the lease.

## 5. Single shutdown coordinator (`src/services/shutdown.coordinator.js`)

It replaces five handlers. The `bin` handler closed the broker and the database and exited without waiting for the
drain, and `app.js` registered SIGTERM/SIGINT twice. The coordinator runs once per process, whatever triggers it:

1. Stop accepting connections.
2. Stop the schedulers. The batch stops at its boundary, and the consumer path claims nothing new
   (`BATCH_SHUTDOWN_DEFERRED`: the batch stays queued).
3. Drain: wait until no batch run, no batch write request, no direct-debit prepare tick and no HTTP request is left,
   for at most `SHUTDOWN_DRAIN_TIMEOUT_MS` (default 5 s; see the measured budget below).
4. Stop the outbox relay.
5. Close the broker.
6. Close the database.
7. Exit 0 (drained) or 1 (timed out, logged `SHUTDOWN_DRAIN_TIMEOUT`).

Tested with a real SIGTERM to the real entry point (`bin/account-service.js` in a child process):

- **Mid-batch:** stops at a boundary, steps in order, exit 0 in well under 10 s, no transaction left open. The guarded
  retry later completes every payment exactly once.
- **Idle:** exit 0.
- **A payment that outlasts the drain timeout:** exit 1. The open transaction commits nothing. Lease recovery and the
  retry complete the batch exactly once.

Measured budget (local image built from this branch with the Dockerfile's `CMD ["npm","start"]` on the local
`node:22-alpine`, isolated network, throwaway replica set; two runs each). With `npm` as PID 1 and `node` as its
child, `docker stop` took 4.2 s, of which the coordinator took about 60 ms: npm keeps the container up about 4.1 s
after node has exited. Started with `node` as PID 1 it took 0.2 s. Under Docker's default 10 s grace period that
leaves about 5.8 s for the sequence, hence the 5 s default. On the VM this must be measured on the exact image and
container (`scripts/test/shutdown-image-isolated.sh`, separate approval).

**Correction (2026-12-31): the 4 s did not reproduce with the repository's real Dockerfile.** Images built with the
real `Dockerfile` (pinned `node:22-alpine@sha256:fe4f6d74...`, node 22.23.4 / npm 10.9.9, `apk add`, `npm install`
in the image) stopped in 0 s (whole seconds) with `npm start` as PID 1, twice, and with `node` as PID 1; every
coordinator step ran, exit 0, broker connections closed cleanly. The 4 s came from the simulation image (unpinned
`node:22-alpine`, node 22.23.1 / npm 10.9.8, `node_modules` copied from the host, no `apk` packages); which of those
differences causes it is not established. The 5 s drain default stays inside the grace period either way. The
exact deployed image on the VM is still unmeasured.

**PROPOSAL D (for approval; not implemented):** make the image's command `CMD ["node", "bin/account-service.js"]`
(node as PID 1; `npm start` is the same command). This is an image change and takes effect only with a separately
approved deployment. It gives the coordinator nearly the whole grace period. Alternatively, set `stop_grace_period`
in Compose, which is a container setting and is not to be changed at this stage.

## 6. Findings and limits (recorded, not changed here)

1. **Startup waits for the broker.** `bin/account-service.js` awaits the messaging middleware before it listens. With
   a configured but unreachable broker it retries 5 s × 10, so the HTTP server does not listen for about a minute
   (pre-existing).
2. **Broker closure: tested against a throwaway broker, idle only.** The node:test suite has no broker. The isolated
   image test with `--broker-image` (a local RabbitMQ on the internal network, generated credentials) shows the
   service's connections (2) open before the stop, none after, each closed cleanly by the client after the
   coordinator's `close-broker` step, and no abrupt close. Not covered: a stop while a consumer handler holds an
   unacknowledged message (finding 3; proposal C).
3. **Non-batch consumer handlers are not counted in the drain.** A message being handled when the channel closes is
   redelivered (at least once; pre-existing). See section 9 for a proposal.
4. **A consumer-path run stopped by shutdown or maintenance still sends a completion event.** The event carries
   `success: false`, although the batch will be retried. This is pre-existing c2 behaviour; the cron path sends none.
5. **The rollback image does not know the guard or the stamp.** See the note at the top and section 7.
6. **New collection and fields.** New collection `batchMaintenanceGuards`, which appears at the first guarded entry
   after deployment (D-IDX: declared here; no index). New fields `batchdetails.maintenanceLockId` and
   `queueRequestId` (no index).
7. **npm as PID 1 used about 4 s of the grace period in the simulation image only**; with the real Dockerfile 0 s (correction above; proposal D).
8. **The entry point and grace period are not yet verified in the image.** The container's real entry point
   (`npm start` → `sh` → `node`) and its signal delivery and stop grace period are checked only by the isolated image
   test (prepared, needs approval to run).

## 7. Queued batches before a rollback (proposal A, IMPLEMENTED in its own PR, owner direction 2026-12-31)

During normal maintenance a queued batch simply stays queued, stamped. Nothing claims it until the release, then the
cron does (claim compare-and-set: once).

For a **rollback to 1dcceb0** it matters: that image's cron claims every `queued` batch and its consumer path claims
`queued` (and legacy `processing`) batches, and posts them under the old protocol. Owner direction: controlled,
audited return of queued batches to pending, only after positively establishing that no financial posting occurred.

`batch-maintenance.js requeue-queued` (`src/services/batch.rollbackRequeue.service.js`):

- only while the guard is locked under the given lock id, only batches carrying that stamp (raw driver, stamp in the
  filter); dry run by default, `--apply` needs `--reason`;
- a queued batch returns to pending only when `findPostedTraces` (primary reads) finds nothing: no posting state, no
  ledger entry under its protocol-2 prefix, no old-protocol entry carrying its reference, posting never started;
- one compare-and-set per batch on the state it was read in (status, `queueRequestId`, `queuedAt`, stamp); a batch
  changed meanwhile is counted, never touched;
- audited: `maintenanceRequeues[]` (when, who, why, lock id, previous queue request and time, evidence);
- a batch with traces, or whose check could not be made, **stays queued** and is counted (exit 4). Nothing is frozen,
  reversed or corrected by this step: finance decides;
- the freeze (`batch-rollback-freeze.js --apply`) refuses while any batch is queued, so no receipt exists and the
  rollback cannot go ahead until every queued batch is resolved.

Tested against the rollback image's own code: a returned batch is claimed by neither its cron nor its consumer path
(a stale `batch.process` message), nor by the current code's consumer path after the release.

**Not covered by A:** work submitted through the rollback image itself. Its queue endpoint queues any pending batch
(and unknown statuses), and it creates new batches: tested, it queues and processes a pending batch. Closing that
needs the legacy fence (section 7b, a database configuration change) or a gateway block, each its own approval.

## 7b. Legacy fence (owner 2026-12-31: "the legacy rollback image must not be allowed to process new work")

**A database configuration change** (`collMod` on `batchdetails`), in its own PR. Installed only by the maintenance
procedure while the lock is held, never by the service (no start, `connectDB` or index path touches it). Applying it
on any environment needs its own approval, and the D-IDX before/after record of collections will show the collection
option while it is installed. The BW-1 maintenance workstream records collection options in its account inventory:
a fence applied without its pins being taken again makes its pre-stop check hold, so any approved application is
coordinated with that workstream first and its DEV / UAT pins are re-taken.

**An existing validator is preserved.** The fence is installed as `{ $and: [existing, fence] }`, so every existing
rule keeps applying; the existing validator (stored as canonical Extended JSON, so regexes and BSON types survive) and
its `validationLevel` / `validationAction` are restored exactly by `unfence-legacy`. The composition is exact only
for an existing validator enforced as strict / error, which is what the fence needs: with `moderate` or `warn`, or
when a document already violates the existing rule, strict enforcement would newly refuse writes the existing
setting allows, so `fence-legacy` refuses and changes nothing. `release` is blocked only by the fence, not by a
restored validator. Fenced statuses are matched case-insensitively.

Why a validator: the rollback image knows neither the guard nor the stamp, and every document state it refuses
somewhere it claims elsewhere (or it queues statuses it does not know). A validator is enforced by the server on every
client's inserts and updates, whatever image sends them.

Rule (`validationLevel: "strict"`, `validationAction: "error"`): every inserted or updated batch document carries this
lock's `maintenanceLockId` AND has a `batchStatus` other than `queued`, `processing`, `processing_in_progress`.

| Path of the rollback image (tested against its own code, 1dcceb0) | With the fence |
|---|---|
| create a batch | refused (no stamp, code 121): nothing created |
| queue a pending batch (`POST /process`) | its first write (-> queued) refused: it answers 500, the batch stays pending |
| cron claim, consumer claim (a stale `batch.process` message) | nothing queued to claim; the claim write would be refused anyway |
| lease recovery | nothing in progress (the freeze ran first) |
| edit a pending batch (add a payment, exclude, resolve) | allowed: no posting |
| delete a pending batch | allowed: MongoDB does not validate deletes (disclosed; no posting) |

Ledger entries: none, because every processing path stops at its first write.

Steps (`batch-maintenance.js`, dry run by default): `fence-legacy` refuses unless locked under the id, while any batch
document would violate the rule (queued: `requeue-queued`; in progress: the freeze; unstamped: lock again), or when
another validator exists (never replaced). `unfence-legacy` removes only this lock's fence and restores the options
recorded at install. `release` refuses while any validator is installed.

Only images tested: the rollback image 1dcceb0. The rollback plan also names the #65 and #66 images as targets; the
fence is image-agnostic (server-side) but they are not exercised here.

## 8. Reconciliation before the release (proposal B, IMPLEMENTED in its own PR, owner direction 2026-12-31)

Owner direction: mandatory financial reconciliation before releasing the maintenance lock.

`batch-maintenance.js reconcile` (`src/services/batch.releaseReconciliation.service.js`; read only, `--apply` records
the result on the guard). Refused unless locked under the id and while a legacy fence is installed. In the lock's
window (since its draining -> locked transition) it counts, each finding blocking:

| Finding | Meaning |
|---|---|
| `createdSince` | a batch created in the window (only something that ignored the lock can create one) |
| `processingSince` | a batch now queued / processing / processed and changed in the window |
| `notStamped` | a batch without this lock's stamp (written by something that ignored the lock) |
| `batchLedgerSince` | a batch ledger entry (`batch-` docNo, any protocol) created in the window |
| `postingStatesSince` | a protocol-2 posting state created in the window |
| `requeuedTraced` | a batch this lock returned to pending (section 7) that now has posting traces |
| `integrityProblems` | a protocol-2 batch with posting states whose `checkBatchPostingIntegrity` fails, not already frozen |
| `unreadable` | a check that could not be made (fail closed) |

Reported, not blocking: batches already frozen for reconciliation (finance's queue, unchanged).

`release` of a locked guard requires a recorded reconciliation for this lock that is newer than every other guard
change (a fence on and off makes it stale). A passing one releases; a failing one releases only with
`--findings-reviewed-by=<who> --findings-digest=<digest>` matching those exact findings, recorded in the history. A
drain never locked is released without one (nothing was stamped). No record is corrected, deleted or reversed.

Also in this PR (2026-12-31, "complete the reconciliation and release safeguards"):

- **Receipts:** every `batch-maintenance.js` step applied with `--apply` that is done or incomplete writes a
  write-once, counts-only receipt (step, outcome, lock id, who, database name, time, the step's counts; keys that
  could carry member data are dropped). `--receipt=<path>` or `$BATCH_MAINTENANCE_RECEIPT_DIR`; an existing path is
  refused before anything changes; refusals and dry runs write none. The freeze already wrote one.
- **Transient guard reads:** at a payment boundary an unreadable guard is read again up to twice (250 ms, 750 ms:
  about 1 s; `BATCH_GUARD_REREAD_DELAYS_MS`) before the batch stops; draining / locked stop at once; still
  unreadable stops (fail closed). Nothing is posted while it waits.
- **Only the fence blocks reconcile / release:** a validator restored by `unfence-legacy` does not.

Still for the owner to decide (unchanged): whether a stop caused by maintenance or shutdown consumes one of the three
guarded attempts. Now it does (the conservative choice: a batch stopped repeatedly is frozen for finance).

## 9. PROPOSAL C: impact on outstanding broker messages (for approval; not implemented)

- **Trigger messages during maintenance:** the consumer runs the job, gets `BATCH_MAINTENANCE`, sends no completion
  event and acks the message. The batch stays queued, and the cron claims it after the release. Nothing is lost and
  nothing is processed twice.
- **Unacked trigger messages at shutdown:** redelivered after the restart. The claim is a compare-and-set on
  `queued`, so a redelivery processes nothing twice.
- **During a rollback to 1dcceb0:** its consumer processes queued batches from redelivered or new trigger messages.
  This is covered by proposal A.
- **Proposal:** count in-flight consumer handlers of every queue in the drain, and cancel consumption before draining,
  so a consumer is stopped only with zero unacknowledged messages. This needs a consumer-cancel hook in
  rabbitmq-middleware (its own repository, separate approval).
- **Proposal:** for finding 6.4, map a consumer-path result with `recoveryScheduled` to no completion event, as the
  cron path does.
