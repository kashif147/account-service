# Batch maintenance lock and single shutdown coordinator

Status: implemented on a review branch (stacked on the guarded-recovery PR). Not deployed. Sections 7-9 and
proposal D are **proposals for separate approval**: nothing in them is implemented.

**Not met by this change (owner requirement, 2026-12-30): "the legacy service cannot receive new processing work
during rollback".** The rollback image (1dcceb0) does not know the guard or the stamp: under the lock it still claims
and processes a queued batch (proven by `batchRollbackCompat.test.mjs`, "the lock does not stop the rollback
image"). Closing it needs a rule for queued batches before a rollback: proposal A.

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
3. `node scripts/batch-rollback-freeze.js` (dry run, counts to the owner), then with approval
   `node scripts/batch-rollback-freeze.js --apply --expect-db=<db> --lock-id=<id> --from-image=<id> --to-image=<id>`.
4. Run the earlier image. **It does not know the lock:** queued batches remain claimable by it until proposal A is
   decided.
5. Roll forward: start the current image, then
   `node scripts/batch-maintenance.js release --apply --expect-db=<db> --lock-id=<id> --by=<who>`. Until the release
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

## 7. PROPOSAL A: state-transition rules for queued batches (for approval; not implemented)

During normal maintenance a queued batch simply stays queued, stamped. Nothing claims it until the release, then the
cron does (claim compare-and-set: once).

For a **rollback to 1dcceb0** it matters, because that image's cron and consumer claim any `queued` batch and post it
under the old protocol (random docNo, no per-payment key). Options:

- **Q1 (no change):** leave queued batches queued. The old image processes them as it did before the upgrade. Nothing
  was posted for them yet, so there is no double posting, but they post with the old protocol's weaker guarantees.
- **Q2 (recommended, explicit step):** a separate `requeue-to-pending` step of the maintenance script, run only in the
  rollback path, only while locked, and only after the freeze. It applies to a queued batch only when
  `findPostedTraces` positively finds nothing. The update is a compare-and-set on `batchStatus: "queued"` and its
  `queueRequestId`, and it pushes a `maintenanceRequeues[]` history entry (when, lock id, by, previous queue request).
  The step produces a counts-only receipt and is never automatic. Users queue the batch again after the roll forward.
  A batch with any trace is frozen for reconciliation instead.
- **Q3 (not recommended):** a new held status. The old queue endpoint does not know it and would queue it again.

## 8. PROPOSAL B: financial reconciliation safeguards (for approval; not implemented)

1. **Before `release`:** for every protocol-2 batch in progress, run `checkBatchPostingIntegrity`. Release refuses
   while any is inconsistent, and reports counts.
2. **Attempt accounting:** a stop caused by maintenance or shutdown currently consumes one of the three guarded
   attempts, like any interruption. Choose: keep (conservative), or do not count maintenance and shutdown stops,
   recording them in `recoveryHistory` only.
3. **Transient guard read failures:** a failure to read the guard at a payment boundary currently stops the batch
   (fail closed), which consumes an attempt. Proposal: up to two re-reads within 1 s before stopping.
4. **Receipts:** a counts-only, write-once receipt for every step (as the freeze script does).
5. **No record changes:** no record is corrected, deleted or reversed by any step.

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

## 10. Recovery attempts and maintenance deferrals (owner direction 2026-12-31)

A maintenance deferral must not consume one of the three recovery attempts; an attempt counts only when actual batch
recovery begins; deferrals are recorded separately; no repeated recovery scheduling while the lock is active.

- `recoveryAttempts` = retries that began. It is incremented in the retry's claim itself (one compare-and-set, inside
  the guarded entry), never at scheduling. After the third retry began, a further interruption freezes the batch
  (`BATCH_RECOVERY_EXHAUSTED`): still at most three automatic retries.
- A run that stops at a payment boundary because maintenance began (guard draining or locked) records a maintenance
  deferral: `recoveryKind: "maintenance"`, `maintenanceDeferrals` + 1, history `deferred:maintenance` with the attempt
  count unchanged, `recoveryNotBefore` = now. It is reconciled with the ledger first, like any retry, and is never
  frozen for exhausted attempts. Its resume is a guarded claim (it begins only after the release) and counts nothing
  (history `resumed:maintenance`). The completion event is not sent (code `BATCH_MAINTENANCE`, as for a deferred
  claim). A guard that cannot be read at the boundary still stops the run, as an interruption (the state is unknown).
- While maintenance is not open, `recoverInterruptedBatches` returns at once (the cron tick also skips it), and a
  pending retry is never re-classified, so recovery is scheduled at most once per interruption.
- Tests: `batchMaintenanceLock.test.mjs` (drain; a stop during the third retry; no scheduling while draining or locked)
  and the updated assertions in `batchGuardedRecovery.test.mjs` / `batchCreateDuplicate.test.mjs` (an attempt
  counted when the retry begins).
