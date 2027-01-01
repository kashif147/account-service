// Durable membership invoice jobs (D5, P1 financial release blocker, owner 2027-01-01): store, intake, one attempt,
// and the recovery sweep. The same mechanism as the event-cancellation refund jobs (services/eventCancellationRefund
// .service.js, #78): the job is stored before any effect and the message is acknowledged only once it is stored; each
// attempt is a compare-and-set claim with a lease (a worker that died is taken over); an outcome is written only
// under the claim that took the job; a failed attempt is retried on a stored schedule; attempts used up, or a
// definitive refusal, freeze the job for finance review. What an attempt does (price and post the invoice) is
// injected as deps.work by the members.subscription.current.updated.v1 handler
// (handlers/application.approval.listener.js), which also wires the sweep.
import { randomUUID } from "crypto";
import MemberInvoiceJob, { ensureMemberInvoiceJobIndexes } from "../models/memberInvoiceJob.model.js";

// Retry schedule after a failed attempt (attempt n waits RETRY_DELAYS_MS[n-1]); after the last one the job is frozen
// for finance: 1 + 6 attempts within about 4 hours (the same schedule as the refund jobs).
export const MEMBER_INVOICE_RETRY_DELAYS_MS = Object.freeze([60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 60 * 60e3, 120 * 60e3]);
export const MEMBER_INVOICE_MAX_ATTEMPTS = MEMBER_INVOICE_RETRY_DELAYS_MS.length + 1;
export const MEMBER_INVOICE_JOB_LEASE_MS = 5 * 60e3; // a claim older than this (its worker died) is taken over
// D7 (owner 2027-01-02): the work throws an error with this code when no catalogue price exists for the membership.
// The job then waits for pricing: rechecked every MEMBER_INVOICE_PRICING_RECHECK_MS, never frozen for it, and the
// check does not use up one of the recovery attempts. Once finance establishes the price, the next recheck posts the
// invoice (same docNo, posting date and pricing reference date as stored at intake).
export const MEMBER_INVOICE_PRICE_MISSING = "MEMBER_INVOICE_PRICE_MISSING";
// D10: no income account for the category (unmapped, or not in the tenant's chart): waits like a missing price
export const MEMBER_INVOICE_INCOME_ACCOUNT_MISSING = "MEMBER_INVOICE_INCOME_ACCOUNT_MISSING";
const WAITING_FOR_CONFIGURATION = {
  [MEMBER_INVOICE_PRICE_MISSING]: {
    alert: "MEMBER_INVOICE_PRICING_MISSING",
    msg: "member invoice not posted: no catalogue price for the membership category - finance must establish the price; rechecked automatically",
  },
  [MEMBER_INVOICE_INCOME_ACCOUNT_MISSING]: {
    alert: "MEMBER_INVOICE_INCOME_ACCOUNT_MISSING",
    msg: "member invoice not posted: the membership category has no income account of its own - finance must map it; rechecked automatically",
  },
};
export const MEMBER_INVOICE_PRICING_RECHECK_MS = 60 * 60e3;
// The finance alert while a job waits for pricing: at the first detection, then at most once per interval (owner
// 2027-01-02: no unnecessary repeated alerts); the hourly rechecks in between log without an alert.
export const MEMBER_INVOICE_PRICING_ALERT_INTERVAL_MS = 24 * 60 * 60e3;

const isDuplicateKey = (err) => err?.code === 11000 || /E11000/.test(String(err?.message || ""));

const DUE_FILTER = (now, leaseMs) => ({
  $or: [
    { status: "pending", nextAttemptAt: { $lte: now } },
    { status: "processing", claimedAt: { $lt: new Date(now.getTime() - leaseMs) } },
  ],
});

export const mongoMemberInvoiceJobStore = {
  ensureReady: () => ensureMemberInvoiceJobIndexes(),
  /** Stores the job of an invoice unless it exists (upsert on the unique key); returns it (the stored one wins). */
  async accept({ tenantId, invoiceKey, doc, now }) {
    const filter = { tenantId, invoiceKey };
    try {
      return await MemberInvoiceJob.findOneAndUpdate(
        filter,
        {
          $setOnInsert: {
            ...doc,
            tenantId,
            invoiceKey,
            status: "pending",
            attempts: 0,
            nextAttemptAt: now,
            history: [{ at: now, attempt: 0, outcome: "accepted" }],
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      ).lean();
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      return MemberInvoiceJob.findOne(filter).lean(); // a concurrent copy stored it first
    }
  },
  /** Claims the job if it is due (pending and due, or processing with an expired lease). */
  claim({ jobId, tenantId, now, leaseMs, claimId }) {
    return MemberInvoiceJob.findOneAndUpdate(
      { _id: jobId, tenantId, ...DUE_FILTER(now, leaseMs) },
      { $set: { status: "processing", claimId, claimedAt: now }, $inc: { attempts: 1 } },
      { new: true },
    ).lean();
  },
  /** Records an attempt's outcome, only under the claim that took the job; false when that claim was taken over. */
  async finish({ job, set, history }) {
    const r = await MemberInvoiceJob.updateOne(
      { _id: job._id, tenantId: job.tenantId, status: "processing", claimId: job.claimId },
      { $set: { ...set, claimId: null }, ...(history ? { $push: { history } } : {}) },
    );
    return r.modifiedCount === 1;
  },
  due({ now, leaseMs, limit }) {
    return MemberInvoiceJob.find(DUE_FILTER(now, leaseMs)).sort({ nextAttemptAt: 1 }).limit(limit).select({ _id: 1, tenantId: 1 }).lean();
  },
};

export const memberInvoiceJobDefaults = Object.freeze({
  jobs: mongoMemberInvoiceJobStore,
  now: () => new Date(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  intakeMaxWaitMs: Infinity, // production: the message waits (unacknowledged) until the job is stored
  retryDelaysMs: MEMBER_INVOICE_RETRY_DELAYS_MS,
  maxAttempts: MEMBER_INVOICE_MAX_ATTEMPTS,
  leaseMs: MEMBER_INVOICE_JOB_LEASE_MS,
  pricingRecheckMs: MEMBER_INVOICE_PRICING_RECHECK_MS,
  pricingAlertIntervalMs: MEMBER_INVOICE_PRICING_ALERT_INTERVAL_MS,
});

/**
 * Stores the invoice's job. Keeps trying while the store is unavailable (the message stays unacknowledged: if the
 * process dies meanwhile, the broker redelivers it); gives up only after deps.intakeMaxWaitMs (unbounded in
 * production), by throwing.
 */
export async function acceptMemberInvoiceJob({ tenantId, invoiceKey, doc }, deps) {
  const started = Date.now();
  for (let round = 0; ; round += 1) {
    try {
      if (!(await deps.jobs.ensureReady())) throw new Error("MEMBER_INVOICE_JOB_INDEX_UNCONFIRMED");
      return await deps.jobs.accept({ tenantId, invoiceKey, doc, now: deps.now() });
    } catch (err) {
      const waited = Date.now() - started;
      deps.logger.error(
        { alert: "MEMBER_INVOICE_INTAKE_RETRY", tenantId, invoiceKey, round, waitedMs: waited, err: err?.message },
        "members.subscription.current.updated.v1: invoice job not stored yet - message kept unacknowledged, retrying",
      );
      if (waited >= deps.intakeMaxWaitMs) throw err;
      await deps.sleep(Math.min(30e3, 1000 * 2 ** Math.min(round, 5)));
    }
  }
}

/** A definitive refusal (a 4xx from the invoice: it will not succeed on retry) freezes the job at once. */
function isDefinitiveRefusal(err) {
  const status = Number(err?.status ?? err?.statusCode);
  return status >= 400 && status < 500;
}

/**
 * One attempt at a job: claim it (only if due), run deps.work(job), record the outcome. A thrown error is a retry
 * (at the stored schedule) until the attempts are used up, then the job is frozen for finance review; a definitive
 * refusal freezes it at once. After a completed attempt, deps.afterInvoice(job, outcome) runs (best effort: the
 * application credit claim). Recording the outcome is separate from the work: if that write fails, the claim
 * expires and the next attempt finds the invoice and records it. Never throws.
 */
export async function runMemberInvoiceJobAttempt({ jobId, tenantId }, deps) {
  const now = deps.now();
  const claimId = `minv-${randomUUID()}`;
  let job;
  try {
    job = await deps.jobs.claim({ jobId, tenantId, now, leaseMs: deps.leaseMs, claimId });
  } catch (err) {
    deps.logger.error({ err: err?.message, jobId: String(jobId), tenantId }, "member invoice job claim failed - the sweep retries it");
    return { jobId: String(jobId), error: "claim_failed" };
  }
  if (!job) return { jobId: String(jobId), skipped: true, reason: "not_due" };
  const attempt = job.attempts;
  const base = { jobId: String(job._id), invoiceKey: job.invoiceKey, attempt };
  let outcome;
  try {
    outcome = await deps.work(job);
  } catch (err) {
    const at = deps.now();
    const message = String(err?.message || err).slice(0, 500);
    const waiting = WAITING_FOR_CONFIGURATION[err?.code];
    if (waiting) {
      // not a failed attempt: the claim's attempt is handed back, the job waits for pricing (never frozen for it)
      const recheckMs = deps.pricingRecheckMs ?? MEMBER_INVOICE_PRICING_RECHECK_MS;
      const since = job.awaitingPricingSince || at;
      const alertEveryMs = deps.pricingAlertIntervalMs ?? MEMBER_INVOICE_PRICING_ALERT_INTERVAL_MS;
      const alertDue = !job.pricingAlertedAt || at.getTime() - new Date(job.pricingAlertedAt).getTime() >= alertEveryMs;
      const fields = { tenantId: job.tenantId, jobId: String(job._id), invoiceKey: job.invoiceKey, docNo: job.docNo, memberId: job.memberId, categoryName: job.categoryName, dateJoined: job.dateJoined, productMatch: err.productMatch ?? null, incomeCodeSource: err.incomeCodeSource ?? null, awaitingPricingSince: since, recheckInMs: recheckMs, err: message };
      if (alertDue) {
        deps.logger.error({ alert: waiting.alert, ...fields }, waiting.msg);
      } else {
        deps.logger.info(fields, "member invoice still waiting for its configuration (finance already alerted)");
      }
      const set = { status: "pending", attempts: attempt - 1, nextAttemptAt: new Date(at.getTime() + recheckMs), awaitingPricingSince: since, lastError: message };
      if (alertDue) set.pricingAlertedAt = at;
      // one history entry per wait, not one per hourly recheck
      const history = job.awaitingPricingSince ? null : { at, attempt, outcome: "awaiting_pricing", detail: message };
      await deps.jobs
        .finish({ job, set, history })
        .catch((e) => deps.logger.error({ err: e?.message, jobId: String(job._id) }, "member invoice job: pricing wait not recorded - its lease expiry rechecks it"));
      return { ...base, error: "price_missing", awaitingPricing: true };
    }
    const frozenCode = isDefinitiveRefusal(err) ? "MEMBER_INVOICE_REFUSED" : attempt >= deps.maxAttempts ? "MEMBER_INVOICE_RECOVERY_EXHAUSTED" : null;
    if (frozenCode) {
      deps.logger.error(
        { alert: frozenCode, tenantId: job.tenantId, jobId: String(job._id), invoiceKey: job.invoiceKey, docNo: job.docNo, memberId: job.memberId, attempts: attempt, err: message },
        "member invoice job frozen for finance review - invoice not posted",
      );
      await deps.jobs
        .finish({ job, set: { status: "review", frozenAt: at, frozenCode, lastError: message }, history: { at, attempt, outcome: `frozen:${frozenCode}`, detail: message } })
        .catch(() => {});
      return { ...base, error: "invoice_failed", frozen: true, frozenCode };
    }
    const delay = deps.retryDelaysMs[Math.min(attempt - 1, deps.retryDelaysMs.length - 1)];
    deps.logger.warn({ tenantId: job.tenantId, jobId: String(job._id), attempt, retryInMs: delay, err: message }, "member invoice job: attempt failed - retry scheduled");
    await deps.jobs
      .finish({ job, set: { status: "pending", nextAttemptAt: new Date(at.getTime() + delay), lastError: message }, history: { at, attempt, outcome: "retry", detail: message } })
      .catch((e) => deps.logger.error({ err: e?.message, jobId: String(job._id) }, "member invoice job: retry not recorded - its lease expiry retries it"));
    return { ...base, error: "invoice_failed", retryScheduled: true };
  }
  const at = deps.now();
  let recorded;
  try {
    recorded = await deps.jobs.finish({
      job,
      set: { status: "completed", outcome, completedAt: at, lastError: null, awaitingPricingSince: null, pricingAlertedAt: null },
      history: { at, attempt, outcome: "completed", detail: outcome?.result ?? null },
    });
  } catch (e) {
    deps.logger.error({ err: e?.message, jobId: String(job._id) }, "member invoice job: outcome not recorded - its lease expiry re-checks it (no second invoice)");
    recorded = false;
  }
  if (recorded === false) deps.logger.warn({ jobId: String(job._id), attempt }, "member invoice job: outcome not recorded under its claim");
  if (deps.afterInvoice) await deps.afterInvoice(job, outcome);
  return { ...base, ...outcome, completed: true, outcomeRecorded: recorded !== false };
}

/** The recovery sweep: every due job (retry due, or a claim whose worker died), oldest first. */
export async function runDueMemberInvoiceJobs({ limit = 50 } = {}, deps) {
  const due = await deps.jobs.due({ now: deps.now(), leaseMs: deps.leaseMs, limit });
  const results = [];
  for (const j of due) results.push(await runMemberInvoiceJobAttempt({ jobId: j._id, tenantId: j.tenantId }, deps));
  return { ran: results.length, results };
}
