# Permanent batch posting protection: design proposal and acceptance matrix

Status: **PROPOSAL for owner approval** (2026-12-29). No code, merge, deploy or data change is made by
this document. It covers the permanent fixes for:

- **B1** (P0, OPEN): re-processing a part-failed batch posts payments twice. Containment on DEV:
  #58 (failed or marked batch never re-queued, claimed or deleted) and CRM #178.
- **B2** (OPEN, contained): a restart during processing stalls the batch queue. Containment on DEV: #59
  (lease-based classification, claim fence, write-ahead posting references).

Containment alone closes neither item.

## 1. Assessment: database topology and transactions

| Environment | Topology | Multi-document transactions | How established |
|---|---|---|---|
| DEV (`account-service-dev`) | MongoDB Atlas, 3-member replica set, writable primary, server 8.0, logical sessions 30 min | **Supported**: a probe started a snapshot / majority transaction, read inside it and aborted it (no write) | Read-only probe from the running DEV container, 2026-12-29 |
| UAT | Recorded layout: the same Atlas cluster as DEV, separate database names | **Expected to be the same**; NOT probed | Not read: the standing rule forbids any UAT read. The same read-only probe can be run against UAT only with the owner's approval (by the UAT session) |
| Tests | Throwaway `mongod`, standalone today: no transactions | Not available today | A throwaway **single-node replica set** (`mongod --replSet`, `replSetInitiate`) on a temp dbpath and a random loopback port gives real transactions offline. Nothing deployed changes |

Conclusion: transactions are suitable and are the primary design (section 2). The design fails closed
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
  upserts on `(tenant_id, doc_no, line_index)`, so a redelivered event is a no-op.

### 2.6 Interruption, graceful shutdown and resume

- **Graceful shutdown (SIGTERM):** the worker stops before its next payment. The in-flight transaction
  either commits or aborts, bounded by a wait (for example 20 s) before `process.exit`. The claim is
  released by a conditional update: the batch goes back to `queued` with `resumeCount + 1`.
- **Crash or kill:** #59's lease applies. For **protocol 2** the classification re-queues the batch
  (new claim on the next tick) instead of failing it, because resuming is now safe: posted payments are
  skipped by their posting key.
- **Resume limit:** after N resumes (proposed 3), the batch is set to failed with
  `requiresReconciliation` and an alert.
- **Protocol-1 batches** (anything claimed before deploy) keep #59: failed, reconciliation, never
  resumed.
- **Owner decision needed:** automatic resume of protocol-2 batches, or resume only on a finance action.
  Recommendation: automatic, since exactly-once is enforced by the database, with the alert raised
  either way.

### 2.7 Failed protocol-2 batches (#58)

A protocol-2 batch that fails on a row error can be re-processed safely (posted rows are skipped).
Proposal: keep #58's refusal for **all** failed batches until the owner approves allowing re-processing
of protocol-2 batches. If approved, the CRM's Trigger Batch explanation changes accordingly.

### 2.8 Reconciliation (read-only)

- `GET /batch-details/:id/reconciliation` (CRM finance read): per payment, its posting document, GL
  entry and amount; totals and counters; mismatches.
- `scripts/assess-batches.mjs --tenant <id>` (read-only, no writes, counts and ids only):
  - stale `processing_in_progress` batches, failed and marked batches, and `requiresReconciliation`;
  - protocol-1 batches with partial posting evidence;
  - GL entries with a batch docNo but no batch;
  - per-member GL-to-balance differences.

  This is the **pre-promotion assessment** the owner asked for. Run on UAT only with owner approval.

### 2.9 Monitoring

Monitoring is a separate owner decision (no monitoring system exists in the platform). Whatever is
chosen, the interrupted, failed and mismatch alerts go through the **outbox**, so a broker outage
cannot lose them. Today #59 publishes its event directly, once.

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
| 5 | Partial failure (row errors) then re-process (protocol 2, if 2.7 approved) | Posted rows skipped; failed rows posted once; totals equal | offline, new | invariant check output |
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
| 20 | End to end on DEV | One fictional test batch with Manual Payment entries, processed; reconciliation endpoint clean | **DEV live, needs owner approval** (creates financial records on DEV) | reconciliation output, counts before and after |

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

## 6. Estimate and risks

**Estimate:** about 4-6 working days, in reviewable increments:

- (a) replica-set test harness + posting collection + indexes + fail-closed gate;
- (b) transactional batch posting path + fence + outbox;
- (c) resume / graceful shutdown / protocol versioning;
- (d) reconciliation endpoint + assessment script + invariant suite + 5,000-row test;
- (e) CRM changes, if 2.7 is approved.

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
