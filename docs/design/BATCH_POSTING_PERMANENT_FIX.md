# Permanent batch posting protection: design proposal and acceptance matrix

Status: revision 3. **Approved by the owner (2026-12-29):** the transaction-based design, the recovery
rules, the monitoring channel, a resume limit of **3** (2.6), the extension to **every posting path**
(2.12) and the legacy-worker queue fence (2.13). No code, merge, deploy or data change is made by
this document. It covers the permanent fixes for:

- **B1** (P0, OPEN): re-processing a part-failed batch posts payments twice. Containment on DEV:
  #58 (failed or marked batch never re-queued, claimed or deleted) and CRM #178.
- **B2** (OPEN, contained): a restart during processing stalls the batch queue. Containment on DEV: #59
  (lease-based classification, claim fence, write-ahead posting references).

Containment alone closes neither item.

## 0. Owner decisions and requirements (2026-12-29)

- **Approved:** the transaction-based design. Each payment transaction contains: a durable unique payment
  posting key, an atomic worker-claim check (a retired worker cannot commit further postings), the ledger
  entry, the member balance update, the payment posting state and the durable outbox event, all in the
  same database transaction. Uncertain commit outcomes are handled safely (2.3); downstream consumers
  tolerate duplicate delivery (2.5). The unique indexes are confirmed before the new protocol is enabled.
- **Scope (owner-approved 2026-12-29):** durable posting protection on every financial posting path:
  write-offs, invoices, receipts, reversals, adjustments, event payments, Stripe payments and refunds
  (2.12). Existing deterministic keys are reused where proven sufficient; working mechanisms are not
  rewritten; legitimate separate transactions stay possible. Atomic posting is in account-service #65
  (awaiting approval).
- **Recovery:** interrupted protocol-2 batches resume automatically ONLY when the previous claim has
  safely expired or been revoked, every committed payment can be identified, completed payments are not
  posted again, the remaining payments can be processed consistently, and reconciliation succeeds.
  Otherwise stop and refer to finance. Resume limit: **3 automatic recovery attempts** (owner-approved; 2.6).
- **Failed batches stay blocked from re-processing**, protocol 2 included (2.7). Legacy (protocol-1)
  interrupted or failed batches stay frozen. No automatic replay of historical transactions.
- **Monitoring:** notification-service as the finance channel; persistent alerts that survive broker
  outages; batch reference, failure reason, processing state and time only (no member or financial
  detail); technical alerts separate from financial reconciliation notifications; no paid provider and
  no external email without further approval (2.9).
- **B1 and B2 stay OPEN**; the account / CRM pair stays unapproved for UAT until acceptance passes; no DEV
  deploy without owner approval; a controlled DEV test plan is approved before any live DEV test batch.

## 1. Assessment: database topology and transactions

| Environment | Topology | Multi-document transactions | How established |
|---|---|---|---|
| DEV (`account-service-dev`) | MongoDB Atlas, 3-member replica set, writable primary, server 8.0, logical sessions 30 min | **Supported**: a probe started a snapshot / majority transaction, read inside it and aborted it (no write) | Read-only probe from the running DEV container, 2026-12-29 |
| UAT | Replica set, 3 members, server 8.0.40, not mongos, writable primary, logical sessions 30 min; account-service runs with `NODE_ENV=staging`, so `autoIndex` is on there | **Supported**: transaction started, read OK, aborted cleanly, no writes (2026-12-29T16:55Z) | **Measured by the UAT workstream** (owner-approved, read-only); not read by this workstream |
| Tests | Throwaway `mongod`, standalone today: no transactions | Not available today | A throwaway **single-node replica set** (`mongod --replSet`, `replSetInitiate`) on a temp dbpath and a random loopback port gives real transactions offline. Nothing deployed changes |

Conclusion: transactions are suitable in both environments and are the design (section 2). Index
creation must not rely on `autoIndex` (on in UAT, off in production): the new indexes are created
explicitly and confirmed (fail closed) as #50 does. The design fails closed
where they are unavailable (503, no posting), and section 3 gives the alternative without transactions,
in case the owner prefers it or a target environment lacks them.

## 2. Design (with transactions)

### 2.1 Posting key and data model

Every batch payment entry already has a subdocument `_id` (`batchPayments[]._id`).

- **Posting key** (deterministic, per payment): `bp:v2:{batchDetailId}:{paymentId}`.
- **Ledger docNo** (deterministic): `batch-v2-{batchDetailId}-{paymentId}`. It replaces today's random
  `batch-{uuid}`. The existing GL unique index `{tenantId, docNo}` becomes a second guard.
- **New collection `batchPaymentPostings`** (one document per posted payment; keeps a 5,000-row batch
  document from being rewritten per payment). Fields:
  - identity: `tenantId`, `batchDetailId`, `paymentId`, `postingKey`;
  - what was posted: `membershipNumber`, `amountCents`, `docNo`, `glTransactionId`, `outboxEventKey`;
  - when and by whom: `claimId`, `postedAt`.

  Indexes:
  - **unique `{tenantId, postingKey}`**;
  - **unique `{tenantId, batchDetailId, paymentId}`**;
  - `{tenantId, batchDetailId}`.

  All are created explicitly at start-up and gated fail-closed, as #50 does: until they are confirmed,
  batch processing does not claim (no posting).
- **Batch document** gains `postingProtocol: 2` (set when a batch is claimed under the new scheme) and
  `postedCount`, which the posting transaction increments. #59's `postingRefs` is not used for
  protocol-2 batches; it stays for protocol-1 history.

### 2.2 State machines

Per payment there is **no persistent intermediate state**: a payment is either not posted (no posting
document) or posted (posting document, GL entry, balance roll-up and outbox event, all committed together).

Batch (protocol 2):

```
pending -> queued -> processing_in_progress (claimId, postingProtocol 2)
   -> processed                                   every payment posted or reported as a row error
   -> queued again (resume)                       lease expired / graceful shutdown: safe, see 2.6
   -> failed (+ requiresReconciliation)           resume limit reached, or an integrity check failed
```

Protocol-1 batches (posted before this change) keep #58/#59 behaviour: never resumed, never
re-processed; interrupted or failed means failed with `requiresReconciliation`.

### 2.3 Transaction boundary (one transaction per payment)

`session.withTransaction()` with snapshot read and majority write concern. Inside it:

1. **Claim fence:** `BatchDetail.updateOne({_id, tenantId, batchStatus: "processing_in_progress",
   processingClaimId: claimId, processingFailedAt: null}, {$inc: {postedCount: 1}, $set:
   {processingProgressAt: now}})`. If nothing matches, the transaction is **aborted**: a worker that lost
   its claim cannot post.
2. **Posting document insert** (`postingKey` unique). A duplicate key means the payment is already
   posted: the transaction is aborted and the payment counts as done (no side effect).
3. **GL entry** `GLTransaction.create([...], {session})` with the deterministic docNo.
4. **Member balance roll-up** `MaterializedBalance.bulkWrite(ops, {session})`.
5. **Outbox row** `enqueueOutboxEvent({eventKey: "journal:{tenantId}:{docNo}", ...}, {session})`
   (the function already accepts a session). The journal event is no longer published directly.

The transaction commits or nothing is visible. A transient error (write conflict, failover) is retried
by `withTransaction`. After commit the worker moves to the next payment.

**Uncertain commit outcome** (`UnknownTransactionCommitResult`, a lost connection during commit, a
timeout): the payment is never re-posted on a guess. The worker re-reads, outside any transaction and
with majority read concern, the posting document by its key: present means committed (count it, go on);
absent after the commit retries are exhausted means not committed. In both cases a repeat attempt is
safe, because the unique key makes a second commit impossible. If the read itself cannot be made, the
worker stops; the batch is left to the lease and recovery (no posting without a definite state).

`postBalancedJournal` serves every journal type. This change adds a **session-aware batch posting path**
(same line building, same accounts) and leaves the other callers unchanged.

### 2.4 Ledger and balance consistency; crash between ledger and roll-up

- Under 2.3 a GL entry and its roll-up are committed atomically: a crash at any point leaves either
  both or neither. An uncommitted transaction is discarded by the server (session timeout). So **the
  crash between the ledger write and the roll-up cannot leave a persistent half-state**. The same holds
  for the outbox row and the posting document.
- A retry after a crash finds no posting document and posts the payment once, with the same docNo.
- **Today's trap, avoided:** `postBalancedJournal` returns early when a docNo already exists and then
  skips the roll-up. The new path never relies on that early return: the posting document is the
  authority, written in the same transaction.
- **Detection (invariant check, read-only):** for a batch, payments = posting documents = GL entries
  (by docNo) = `postedCount`. For a tenant, the per-member totals recomputed from the GL equal
  `MaterializedBalance` (the logic of `scripts/rebuild-materialized-balances.js` in dry-run). A
  mismatch is reported and alerted, **never corrected automatically**. Repair is a separate,
  owner-approved step (for example the existing rebuild script with `--apply`).

### 2.5 Concurrency and duplicate delivery

- **Concurrent workers on one batch:** only the claim holder's transactions match step 1. A second
  worker's write conflicts on the batch document and its transaction aborts. On retry it no longer
  holds the claim and stops.
- **The same payment posted twice** (any cause): unique `postingKey`, and unique GL docNo as a second
  guard. One commits; the other aborts with no side effect.
- **Duplicate message delivery** (`batch.process.requested`, or a duplicate cron tick): the claim is a
  compare-and-set (#55). Even if two runs held work, each payment posts once (above).
- **Journal event redelivery** (outbox relay retries): `eventKey` is unique in the outbox. Reporting
  upserts on `(tenant_id, doc_no, line_index)`, so a redelivered event is a no-op. Every other consumer of
  the events this design moves to the outbox is checked and, where needed, made to dedupe on `eventKey`
  (notification-service alerts included; matrix row 23).

### 2.6 Interruption, graceful shutdown and resume

- **Graceful shutdown (SIGTERM):** the worker stops before its next payment. The in-flight transaction
  either commits or aborts, bounded by a wait (for example 20 s) before `process.exit`. The claim is
  released by a conditional update: the batch goes back to `queued` with `resumeCount + 1`.
- **Crash or kill:** #59's lease applies. For **protocol 2** the classification re-queues the batch
  (new claim on the next tick) instead of failing it, because resuming is now safe: posted payments are
  skipped by their posting key.
- **Resume conditions (owner):** a protocol-2 batch is resumed automatically only when all hold:
  (1) the previous claim expired (no progress for the lease) or was revoked, and the revocation is a
  committed compare-and-set, so the old worker's next transaction aborts at the fence; (2) every
  committed payment is identifiable: each posting document matches exactly one GL entry by docNo and
  one batch payment by `paymentId`; (3) no payment has more than one posting (unique index, re-checked);
  (4) the remaining payments are still in the batch, unchanged since claiming (amounts and members
  hashed into the claim); (5) the pre-resume reconciliation of the batch is clean (2.8). If any check
  fails: the batch is set to failed with `requiresReconciliation`, referred to finance with an alert,
  and never resumed.
- **Recovery attempts (owner-approved 2026-12-29): at most 3.**
  - The count is `recoveryAttempts` on the batch, incremented in the same compare-and-set that re-queues
    it, so it survives service restarts and cannot be lost or double-counted.
  - Controlled delay: a re-queued batch carries `notBeforeAt`; the cron does not claim it earlier.
    Delays 2 min, 10 min, 30 min for attempts 1-3 (configurable; an attempt never starts inside the
    lease of the previous claim).
  - Before each retry, every uncertain outcome is reconciled first: each payment recorded as in flight
    is resolved by its posting key (posting document present = committed; absent = not committed), and
    the batch reconciliation (2.8) must be clean.
  - Stop immediately (failed + `requiresReconciliation` + finance alert, never resumed) on: a financial
    inconsistency (a GL docNo without its posting document or the reverse, a posting whose amount or
    member differs from the batch payment, a balance mismatch), an invalid or foreign claim, a payment
    set changed since claiming, missing or duplicate payment ids, indexes or transactions unavailable,
    or any non-recoverable error.
  - After the third unsuccessful attempt the batch is frozen (`failed` + `requiresReconciliation` +
    `recoveryExhaustedAt`) and finance is notified (2.9).
  - Legacy (protocol-1) batches and genuinely failed batches are never resumed automatically.
- **Protocol-1 batches** (anything claimed before deploy) keep #59: failed, reconciliation, never
  resumed.
- **Owner decision (2026-12-29):** automatic resume, under the conditions above; alert raised either way.

### 2.7 Failed protocol-2 batches (#58)

**Owner decision (2026-12-29): failed batches stay blocked from re-processing, protocol 2 included.**
#58's refusal (API 409 `BATCH_PROCESSING_FAILED`, CRM Trigger Batch disabled with the explanation, no
delete) applies unchanged. Matrix row 21 proves it for a failed protocol-2 batch. Re-processing a failed
protocol-2 batch is technically safe (posted rows are skipped) but is a future change needing separate
approval (row 5, "future").

### 2.8 Reconciliation (read-only)

- `GET /batch-details/:id/reconciliation` (CRM finance read): per payment, its posting document, GL
  entry and amount; totals and counters; mismatches.
- `scripts/assess-batches.mjs --tenant <id>` (read-only, no writes, counts and ids only):
  - stale `processing_in_progress` batches, failed and marked batches, and `requiresReconciliation`;
  - protocol-1 batches with partial posting evidence;
  - GL entries with a batch docNo but no batch;
  - per-member GL-to-balance differences.

  This is the **pre-promotion assessment** the owner asked for. Run on UAT only with owner approval.

### 2.9 Monitoring (owner decision 2026-12-29)

- **Channel:** notification-service (existing), no paid provider, no external email.
- **Persistent:** each alert is a record in account-service (`batchAlerts`: kind, batch reference, state,
  reason, time, acknowledged-by / at) written in the same transaction as the state change it reports,
  plus an outbox event to notification-service. A broker outage delays delivery; it cannot lose the alert,
  and the record stays visible until acknowledged.
- **Content:** batch reference, failure reason, processing state and time only; no member, amount or
  ledger detail.
- **Two audiences:** *operational* (technical staff: interrupted processing, resume attempts, irrecoverable
  failures, index gate closed) and *financial reconciliation* (finance: a batch requiring reconciliation,
  a reconciliation discrepancy). Separate event types and recipients (to be mapped in notification-service
  with its owner's routing; recipients by role, never hard-coded people).
- #59's direct event and log line stay as an additional signal.

### 2.10 Migration and back-fill

- **No back-fill of historical GL rows or batches.** Protocol-1 postings have random docNos and no
  batch link, so they cannot be mapped reliably, and the owner forbids automatic correction. They are
  reported by the assessment script, not changed.
- **New indexes:** on a new, empty collection, so the build is cheap. The existing GL `{tenantId, docNo}`
  index is unchanged.
- **At deploy:**
  - a batch already `queued` (no postings) is claimed as protocol 2;
  - a batch `processing_in_progress` under the old code is protocol 1, and #59 classifies it failed
    with reconciliation;
  - nothing pending changes.
- **UAT promotion:** no data migration; the new collection and indexes only. The pre-promotion
  assessment (read-only) must be run and reviewed first.

### 2.11 Effect on #49-#59

| PR | Effect |
|---|---|
| #49 amountCents | Unchanged. The posting document stores `amountCents` |
| #50-#53 intake idempotency | Unchanged (they protect creation and entry, not posting) |
| #54 pending-only entry, #55 queue compare-and-set | Unchanged; still required |
| #56, #57 recent submissions, possible duplicate | Unchanged |
| #58 failed-batch refusal | Unchanged for protocol 1; protocol 2 per 2.7 (owner decision) |
| #59 interrupted processing | The lease and fence are kept. Protocol 2: re-queue (resume) instead of fail; `postingRefs` replaced by posting documents |
| #60 (in review) | Removes the only other direct batch posting path; required before this |
| #61 (in review) | Unchanged; still required |

### 2.12 Every posting path (owner-approved 2026-12-29)

Every GL entry in account-service is created in one place, `postBalancedJournal` (27 callers in 9
files: journal controller, credit notes, journal adjustments, member credit operations, payment
reassignment, payments / Stripe webhook, event registration approval, event cancellation refunds,
reminder eligibility write-off). The balance roll-up is written there and by the two refund re-link
functions (`relinkRefundGlFromApplicationToMember`, `relinkPostedRefundGlFromRefundDocuments`), which
rewrite a GL entry's lines and then apply the old effect backwards and the new one forwards, in three
separate writes.

Today every one of these can leave a GL entry without its roll-up (a crash after `GLTransaction.create`),
and a retry with the same docNo then returns early and never applies it.

Change (in the same programme, its own PR):
- `postBalancedJournal` runs the GL entry, the roll-up and the journal event (outbox) in ONE
  transaction. A caller can pass its own session (the batch path does, to add its claim fence and posting
  document); otherwise it opens its own.
- The early return on an existing docNo stays, and becomes safe: for any entry created after the change,
  existence implies its roll-up committed with it.
- The two re-link functions run their GL update and both roll-ups in one transaction.
- Each caller keeps its own idempotency source (credit note docNo, adjustment docNo, payment and refund
  ids, event registration ids). The matrix gets a row per path family (rows 24-28).
- Entries created before the change: detection only (the invariant check, 2.4); no automatic correction.

Duplicate protection per path (measured 2026-12-29 from the code): atomic posting (#65) makes each entry
all-or-nothing; whether a REPEAT is refused depends on the docNo being stable for the same business event.
| Path | docNo source | Duplicate-safe on repeat? | Change |
|---|---|---|---|
| Batch payments | `batch-<random uuid>` | No | Protocol 2: `batch-v2-{batchDetailId}-{paymentId}` + `batchPaymentPostings` unique keys (increment c) |
| Write-off (`writeOff`) | caller's docNo, else `WO-<time+random>` | Only if the caller sends a docNo | Require a caller key (or derive one from the target + amount + request key); a repeat with the same key is a replay |
| Invoice, receipt, application-credit claim | caller's docNo (request body) | Yes if the caller keeps it stable | Verify each caller sends a stable docNo; refuse a missing one |
| Reversals (receipt, write-off, claim) | caller's `reversalDocNo` | Yes if stable | As above; plus "a docNo is reversed at most once" (unique reversal target) |
| Credit notes, journal adjustments | `CN-{docNo}`, `JADJ-{docNo}` from the approved document | Yes | Reuse (proven by the approve compare-and-set) |
| Event payments / registrations / refunds | `RCP-EVT-{paymentId}`, `INV-EVT-{registrationId}`, `RFD-EVT-{refundId}`, ... | Yes | Reuse |
| Stripe payments and refunds | `RCP-{paymentId}`, `RFD-{refundId}` | Yes | Reuse |
| Prorata / category change | derived from the parent docNo | Yes | Reuse |
Legitimate separate transactions stay possible: a new business event gets a new key (a second real
payment by the same member is a different payment id / caller key), never refused as a duplicate.

### 2.13 Legacy workers cannot process new-protocol batches (owner-approved C3c)

An old scheduler (the obsolete container, an Azure instance, or any image before this change) claims
batches with `batchStatus` in {`queued`, `processing`}. Protocol-2 batches are therefore queued as
`queued_v2` and claimed into `processing_v2`, values no earlier code reads or writes; the new cron claims
only those. Every reader of `batchStatus` (backend filters, the consumer path, CRM status labels and
filters) is enumerated in the increment's PR and mapped (CRM shows "Queued" / "Processing"), and a test
runs the claim filters of the earlier released images against a `queued_v2` batch to prove none matches.
Protocol-1 batches keep their status values and stay frozen as today.

**Revision note (2026-12-29, pending owner decision):** the earlier images' queue endpoint queues any status
it does not recognise, so an in-flight `processing_v2` batch could be re-queued and posted again under the
rollback image. `BATCH_POSTING_ROLLBACK_PLAN.md` section 4 proposes keeping `processing_in_progress`
(+ `postingProtocol: 2`) for in-flight and recovery-pending batches instead; `queued_v2` becomes optional.

### 2.14 Fail-closed gates before enabling financial processing

- Unique indexes are confirmed (listed and compared, never assumed from `autoIndex`, which is off in
  production) before the affected processing runs: `{tenantId, docNo}` on GL entries, `eventKey` on the
  outbox, the `batchPaymentPostings` keys and the balance key. Account-owned new collections create
  theirs explicitly; the GL index is verified, not created at runtime (it is a migration step).
- Transaction capability is confirmed at startup (a session with a no-op transaction) and on failure.
- Until both pass, posting answers 503 and the batch cron claims nothing. Gaps found: #65 has no startup
  index confirmation yet (DEV has the indexes; production would rely on the migration), to be added
  before any deploy.
## 3. Alternative without multi-document transactions

If transactions are unavailable or not wanted, an independently idempotent recovery gives the same
end state:

1. A posting document is written ahead in state `intent` (unique key, deterministic docNo), conditional
   on the claim.
2. GL entry with the deterministic docNo (unique), then the state becomes `ledgerWritten`.
3. Balance roll-up as **per-document idempotent updates**: each `MaterializedBalance` document records
   the docNos applied to it, and the `$inc` is conditional on the docNo not being there yet (single-
   document atomic). Then the state becomes `balanceApplied`.
4. Outbox row (unique eventKey), then the state becomes `posted`.

A sweeper drives any posting not yet in `posted` forward idempotently (each step is safe to repeat), so
a crash between any two steps is repaired, never duplicated.

Cost: more code and states, and an applied-docNo list on balance documents that has to be bounded (for
example per year). **Recommendation: transactions (section 2).**

## 4. Acceptance matrix

Offline means a throwaway single-node replica set with fictional data. DEV live needs a DEV test
batch, which is a write that needs owner approval.

| # | Scenario | Expected outcome | Test type | Evidence |
|---|---|---|---|---|
| 1 | Same batch request repeated, same idempotency key | One batch; repeats 200 replayed | offline (exists, #51) | test name and pass in suite output |
| 2 | Same details, different key | Possible-duplicate warning; confirmed: second batch (legitimate) | offline (exists, #57) | as above |
| 3 | Concurrent process requests | One queues; others 400 `BATCH_ALREADY_QUEUED` | offline (exists, #55) | as above |
| 4 | Two workers or claims on one batch | One posts; every payment once; the other stops | offline, new | posting count = payments, GL by docNo = payments |
| 5 | FUTURE, only if separately approved: partial failure then re-process (protocol 2) | Posted rows skipped; failed rows posted once; totals equal | not built now | — |
| 6 | Crash before the first post | Re-queued (protocol 2); resume posts all once | offline, new: SIGKILL child (#59 harness) | counts before and after |
| 7 | Crash after the GL write, before the roll-up commits | Transaction aborted: no GL entry, no balance; resume posts once | offline, new: kill inside the transaction | GL count, balance equal to recomputed, posting count |
| 8 | Crash after the roll-up, before commit | Same as 7 | offline, new | same |
| 9 | Crash after commit, before the next payment / before completion | Resume skips posted payments, posts the rest once, completes | offline, new | same |
| 10 | Graceful shutdown during posting | In-flight payment commits or aborts; batch re-queued; resume completes once | offline, new: SIGTERM child | same |
| 11 | Worker that lost its claim (hung, then wakes) | Its next transaction aborts at the fence; nothing posted after classification | offline, new (stricter than #59: zero, not "at most one") | GL count unchanged after wake |
| 12 | Duplicate delivery of `batch.process.requested` / duplicate tick | Each payment once | offline, new | invariant check |
| 13 | Journal event redelivered | One reporting row set (upsert) | offline: outbox relay twice; reporting upsert is existing behaviour | outbox unique key; relay test |
| 14 | Broker down during posting | Posting unaffected; events delivered by the relay later | offline, new | outbox PENDING then PUBLISHED |
| 15 | Ledger vs balance reconciliation | Invariant holds after every scenario above; an injected mismatch is detected and alerted, not corrected | offline, new | invariant report |
| 16 | Protocol-1 batch interrupted after deploy | Failed with reconciliation, never resumed (#59) | offline (exists) | as above |
| 17 | Indexes missing | No claim, no posting (fail closed) | offline, new | 0 GL entries |
| 18 | 5,000-row batch | Completes; every payment once; time recorded against develop's | offline, new (performance) | duration, counts |
| 19 | Tenant isolation | Postings, keys and reconciliation per tenant only | offline, new | cross-tenant assertions |
| 20 | End to end on DEV | One fictional test batch with Manual Payment entries, processed; reconciliation endpoint clean | **DEV live, needs owner approval** (creates financial records on DEV); controlled test plan first | reconciliation output, counts before and after |
| 21 | Failed protocol-2 batch, re-process attempted | API 409 `BATCH_PROCESSING_FAILED`, no queue; CRM Trigger Batch disabled with the explanation, no delete; cron never claims it | offline, new (API) + CRM page test | GL count unchanged; page test |
| 22 | Uncertain commit outcome (commit result unknown, connection lost at commit) | Outcome resolved by reading the posting document; payment counted once; never re-posted on a guess | offline, new (fault injection at commit) | posting count = GL count = 1 |
| 23 | Duplicate delivery to downstream consumers (journal event, alerts) | Reporting rows once (upsert); notification shown once (dedupe on eventKey) | offline, new | consumer test output |
| 24 | Any posting path: crash after the GL write, before the roll-up | Nothing committed; retry posts once with roll-up | offline, new, per path family | GL and balance recomputed equal |
| 25 | Credit note approve repeated / concurrent | One GL entry, one roll-up | offline, new | invariant |
| 26 | Journal adjustment approve repeated / concurrent | One GL entry, one roll-up | offline, new | invariant |
| 27 | Stripe webhook redelivered / concurrent with reconcile | One GL entry, one roll-up | offline, new | invariant |
| 28 | Refund re-link crash between its writes | Either old or new state, never mixed; balance equal to recomputed | offline, new | invariant |
| 29 | Alert persistence: broker down when an interruption is classified | Alert record committed with the classification; delivered when the broker returns; content has no member or amount | offline, new | alert record, outbox PENDING then PUBLISHED |
| 30 | Resume refused when an integrity check fails (e.g. a posting with no GL entry, a changed payment) | Batch failed + requiresReconciliation + finance alert; no posting | offline, new | GL count unchanged; alert record |

## 5. Release gate

The financial integrity suite becomes a mandatory release gate for account-service.

- **Pass criteria:** all rows above pass, plus the existing `npm run test:node` suite: 0 fail,
  0 skipped, 0 cancelled, completeness check clean.
  - The replica-set tests must actually run; a missing `mongod` is a failure, not a skip.
  - Two consecutive full runs must pass.
  - The suite's existing intermittent test (add-profile answering 404 during an import race, recorded
    separately) must be fixed first, so the gate is deterministic.
- **Live DEV checks:** row 20, and a look-only check of the reconciliation view. They need a DEV test
  batch, which is an owner-approved write. All other rows are offline.
- **Before any promotion:** the read-only assessment (2.8) on the target environment, reviewed by the
  owner.
- **Rollback compatibility:** a deployed change that alters the posting protocol or the database state
  retires earlier images on the DEV image allowlist (C4); only approved, compatible images can be deployed
  or rolled back to.

## 6. Estimate and risks

**Estimate:** about 6-9 working days with the extended scope (2.12) and monitoring (2.9), in reviewable
increments, each its own PR for owner approval:

- (a) replica-set test harness + posting collection + indexes + fail-closed gate;
- (b) transactional batch posting path + fence + outbox;
- (c) resume / graceful shutdown / protocol versioning;
- (d) reconciliation endpoint + assessment script + invariant suite + 5,000-row test;
- (e) transactional `postBalancedJournal` and the re-link functions for every posting path (2.12);
- (f) persistent alerts + notification-service routing (2.9; notification-service is its own PR);
- (g) CRM: the reconciliation view and the alert surface (look-only), no change to Trigger Batch (2.7).

**Risks:**
- **Throughput:** about 5 writes per payment in one transaction; a 5,000-row batch takes longer.
  Measured in row 18 before any decision.
- **Transaction limits:** each transaction is small (one payment), well inside the 60 s / 16 MB limits.
  Write conflicts on the batch document are retried.
- **Shared code:** `postBalancedJournal` is shared; the new batch path must reuse its line-building
  and accounts exactly. Covered by an equality test of the produced lines for the same input.
- **UAT on promotion:**
  - no back-fill;
  - new empty collection and indexes;
  - UAT batches in progress at deploy are classified as protocol 1 (failed with reconciliation);
  - the UAT topology must be probed (not done; needs approval);
  - the pre-promotion assessment reads UAT batches and GL (needs approval).
- **Historical data:** protocol-1 duplicates, if any exist, are only reported. Correcting them is a
  separate finance decision.
