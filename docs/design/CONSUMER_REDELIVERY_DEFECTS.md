# Consumer redelivery defects (recorded 2026-12-31)

Found by the redelivery inventory of this service's RabbitMQ consumers (account-service PR #74, design doc
`BATCH_MAINTENANCE_LOCK.md` section 9). Priorities set by the owner (P0) and by impact (the others). Each is a
targeted idempotency or recovery change; none is a messaging redesign.

| # | Defect | Priority | Impact | Status |
|---|---|---|---|---|
| D1 | `events.event.cancelled.v1`: two copies running at once (two instances, a duplicate publish, a redelivery overlapping the first run) each create a Refund and each post a ledger entry for the same payment: the read-then-create had no unique key behind it, and the docNo came from each new Refund's id. On the manual (external) path two Refund records each ask finance for a payout; on the Stripe path Stripe's idempotency key holds the money but two Refund rows and two ledger entries are recorded. | **P0** (owner) | Duplicate refund records and duplicate ledger postings; on the manual path a possible double payout. | **Fixed in this PR** (commit 1): `eventCancellationKey` under a unique index, losing copies adopt the winner's Refund, fail closed until the index is confirmed. Reproduced first against the unfixed code (4 copies: 4 Refunds; 3 Stripe copies: 3). |
| D2 | `events.event.cancelled.v1`: a crash after the Refund is created and before its ledger entry: a redelivery finds the Refund and skips, so the refund never reaches the ledger. | **P1** | Money has left (Stripe or payout) and the ledger does not show it, silently; found only by reconciliation. | **Fixed in this PR** (commit 2, separable): a Refund whose ledger entry was never attempted (`glStatus` unset) is completed on redelivery under the same docNo (posted once); a refused posting (`gl_failed`) is left for finance as before. |
| D3 | `members.subscription.current.updated.v1`: the invoice and the pro-rata adjustment are two separate transactions; a crash between them loses the pro-rata for good (the redelivery finds the invoice and stops). | **P1** | The member's balance is wrong (the pro-rata adjustment is missing), silently. | Open. Proposed targeted fix: on redelivery, check each fixed docNo (`INV-…` and `…-PRORATA`) on its own instead of stopping at the invoice, so a missing pro-rata is posted once. |
| D4 | `batch.process.requested.v1`: the consumer publishes `batch.process.completed.v1` after every run, so a redelivery re-sends it ("already processed, processed: 0"), and a run interrupted mid-batch reports `success: false` for a batch that guarded recovery will resume. | **P2** | Finance users are told a batch failed when it will complete (and see duplicate notices); no ledger effect (the GL is posted once). | Open. Proposed targeted fix: send no completion event for a run that ended as recovery-scheduled or replayed nothing; the job's own events (completed / frozen) remain the source of truth. |

Also recorded (not a defect of a handler): several guards rely on unique indexes that are only declared in
schemas (`autoIndex` is off in production): PaymentLink, `Payment.idempotencyKey`, Refund `stripe.refundId`,
User, provisioning StepResult. Only the GL, outbox and batch-posting indexes are confirmed by the ledger gate,
and D1's index by its own check. Whether those indexes exist in each database is unverified.
