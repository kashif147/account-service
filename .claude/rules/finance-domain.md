# Ledger tenancy (Phase 2B-PARALLEL-2)

The 9 GL models (`glTransaction`, `coa`, `materializedBalance`, `balance`, `journal`,
`creditNote`, `journalAdjustment`, `reconciliationRecord`, `reportSnapshot`) carry a required
`tenantId` added by `models/plugins/tenantScoped.plugin.js`. The plugin **throws** (fails
closed) on any query, update, delete, aggregate (first stage must `$match` a single tenantId),
`bulkWrite` or `insertMany` that is not pinned to one tenant, and on any update that changes
`tenantId`. So `findById(id)` is rejected: use `findOne({ _id: id, tenantId })`. The tenant
always comes from `helpers/tenantScope.js` `requireTenantId(req)` (trusted auth context, never
body/query/header), from the owning record (Payment/Refund/BatchDetail `tenantId`) on
webhook/job paths, or from `resolveLedgerEventTenant()` on consumers (envelope canonical; an
envelope/data mismatch throws and is quarantined via retry -> DLQ). `postBalancedJournal`
requires a tenant.

Uniqueness is per tenant: `{tenantId, docNo}` (GL, credit notes, journal adjustments),
`{tenantId, code}` (CoA), `{tenantId, memberId, ...}` (Balance, MaterializedBalance),
`{tenantId, type, label}` (ReportSnapshot). The Chart of Accounts is tenant-owned:
`config/chartOfAccountsTemplate.js` is only a template, cloned per tenant by
`services/coaProvisioning.service.js` / `scripts/provision-tenant-coa.js` (missing codes only,
idempotent). A tenant without a provisioned chart cannot post ("Unknown account").

Migration: `scripts/migrations/ledger-tenancy.js` (`--report` default; `--backfill
--tenant=<id> --confirm-single-tenant`, `--create-indexes`, `--drop-legacy-indexes`, each
needs `--apply`). `scripts/rebuild-materialized-balances.js --tenant <id>` rebuilds one
tenant's balances (dry-run unless `--apply`) and no longer touches indexes. Operator scripts
that must span tenants use the raw driver (`Model.collection`), which bypasses the plugin.

# Double-entry accounting / GL

`journal.service.js`, `glJournalReplication.service.js`, `ledgerActions.service.js` implement
invoice/receipt/write-off/category-change/credit-note posting against `journal.model.js`,
`glTransaction.model.js`, `balance.model.js`, `materializedBalance.model.js`. `coa.model.js` is the
Chart of Accounts (see `account-service.coas.md` for the seeded code list — e.g. `4900` is the
generic adjustments/contra-income account used for pro-rata and category-change adjustments).
Membership invoices (`journal.controller.js` `invoice()`, called by the subscription consumer): the invoice
`INV-…` and its pro-rata adjustment `INV-…-PRORATA` are posted in ONE ledger transaction (D3, 2027-01-01), so
both or neither commit; an uncertain commit is resolved by reading both back. Invoices posted before that may lack
their adjustment: not corrected automatically. Matrix: `src/tests/invoiceProrataAtomic.test.mjs`. D5 (P1 financial
release blocker, owner 2027-01-01; fix pending approval): each membership invoice is a durable job (`memberinvoicejobs`,
`services/memberInvoiceJob.service.js`), stored before pricing or posting, the message acknowledged only once it is
stored; posting date and docNo fixed at intake; retried by an in-service sweep on a stored schedule, frozen for finance
review on a 4xx refusal or when its attempts are used up (never resumed automatically); at most one invoice. Same
mechanism as the event-refund jobs (D2). Invoices lost before the fix are not recreated. Matrix:
`src/tests/memberInvoiceRecovery.test.mjs`. D7 (P1, owner 2027-01-02; fix pending approval): a
membership invoice is posted only at a catalogue price; without one the job waits for pricing (alert
`MEMBER_INVOICE_PRICING_MISSING`, rechecked every `MEMBER_INVOICE_PRICING_RECHECK_MS`, 1 h, without using up an
attempt, never frozen for it) and posts once the price exists; a no-fee category and an existing invoice are settled
first. Matrix: `src/tests/memberInvoicePricing.test.mjs`. Still open in `docs/design/CONSUMER_REDELIVERY_DEFECTS.md`:
D6 (P1: the credit claim after the invoice is best effort; a failure leaves a paid member owing), D8 (category changes
post default-fee differences), D9 (the application payment guard accepts the default fee), D10 (income code defaults
to 4000).
`journalAdjustment.service.js` + `journalAdjustment.model.js` handle manual finance-team GL
adjustments (draft → approved workflow, like credit notes). See the `membership-finance-processing`
skill for the full finance policy/workflow reference and `JOURNAL_ENTRIES_GUIDE.md` in this repo for
worked posting examples.

# Events/courses cancellation refunds

`services/eventCancellationRefund.service.js`, driven by `events.event.cancelled.v1` (see
`rabbitmq-events.md`), automatically refunds every paid registration when events-service cancels
a whole event — full amount, no finance-approval gate. It mirrors
`handlers/eventRegistration.approval.listener.js`'s `postJournalForEventPayment()` GL structure
in reverse (net effect DR income code / CR clearing code, since that's the net effect of the
original Receipt→Invoice→Claim triple), rather than `payments.service.js`'s membership-oriented
`postJournalForRefund()` (DR member 2020 bucket) — the two payment domains use structurally
different accounts, so one function cannot correctly reverse the other's postings. Idempotency
guard (P0 fix 2026-12-31): each event-cancellation Refund carries `eventCancellationKey`
(`evtcancel:{paymentId}`) under a partial unique `{tenantId, eventCancellationKey}` index
(`tenant_eventCancellationKey_unique`, created explicitly by `ensureEventCancellationRefundIndex()` at
startup because `autoIndex` is off in production). The handler first looks the Refund up (by key, or by
`metadata.reason` for rows created before the key); a concurrent copy that loses the create on the index
adopts the winner's Refund, so its ledger docNo (`RFD-EVT-{refund id}`) is the same and nothing is posted
twice. On the Stripe path the payment intent's refunds are read first and an event-cancellation refund found there is
adopted (no second provider refund, also after Stripe's idempotency key expired). A Refund whose ledger entry was never attempted (`glStatus` unset: a crash between the Refund and
its posting) is completed on redelivery under the same docNo (D2, P1); a refused posting (`gl_failed`) is
left for finance, and so is a Refund created before the key without a ledger outcome (historical: alert
`EVENT_REFUND_LEDGER_UNCONFIRMED`, never posted automatically). Durable recovery (D2, 2027-01-01): the handler first stores one job per payment (`models/eventRefundJob.model.js`,
`eventrefundjobs`, unique `{tenantId, paymentId}`, created explicitly) and acknowledges the message only once they are stored
(it keeps trying, the message unacknowledged, while the store is unavailable). Each job's attempts and next retry are stored
(`EVENT_REFUND_RETRY_DELAYS_MS`, 1 + 6 attempts within about 4 h); the sweep `startEventRefundRecoveryCron` (every
`EVENT_REFUND_RECOVERY_INTERVAL_MS`, 60 s; stopped by the shutdown coordinator) retries due jobs and takes over a claim older
than 5 min. New keyed Refunds start `glStatus: "pending"`; a transient ledger error leaves them pending, a 4xx refusal is
`gl_failed`. Attempts used up, a ledger refusal, or a Refund from before the key without a ledger outcome: job `status: "review"`
(alert), never posted automatically. Until the refund key index is confirmed no job is processed (jobs wait; nothing thrown).

# SEPA Direct Debit

`directDebitRun.service.js` drives the run lifecycle (`directDebitRun.model.js`,
`directDebitRunItem.model.js`, `directDebitMandate.model.js`). `pain008.service.js` generates
PAIN.008 collection XML; `pain002.service.js` parses PAIN.002 reject/unpaid reports;
`sepaReferenceGenerator.js` + `sepaReferenceSequence.model.js` generate SEPA references. See the
`aib-sepa-pain-files` skill for the AIB-specific XML format and reconciliation rules.

# Reconciliation

`reconciliation.service.js` + `reconciliationRecord.model.js`, exposed via `finance.routes.js` (seed,
import bank statement, auto-match, manual match, suspense, settle, dashboard).

# Key models

- `payment.model.js`, `refund.model.js` — Stripe payment tracking
- `journal.model.js`, `glTransaction.model.js`, `balance.model.js`, `materializedBalance.model.js` —
  double-entry accounting / GL
- `journalAdjustment.model.js` — manual GL adjustments
- `creditNote.model.js` — credit notes (Draft → Approved/Cancelled)
- `coa.model.js` — Chart of Accounts
- `directDebitMandate.model.js`, `directDebitRun.model.js`, `directDebitRunItem.model.js`,
  `sepaReferenceSequence.model.js` — SEPA Direct Debit
- `reconciliationRecord.model.js` — bank reconciliation
- `batch.detail.model.js` — uploaded batch job tracking
- `template.model.js` — saved grid filter/column templates (see `request-pipeline.md`)
- `user.model.js` — CRM user sync (from `user.events`)
- `product.model.js`, `productType.model.js`, `pricing.model.js` — synced from product-service via
  events
- `reportSnapshot.model.js` — pre-computed report snapshots
