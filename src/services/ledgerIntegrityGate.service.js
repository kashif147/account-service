import mongoose from "mongoose";
import GLTransaction from "../models/glTransaction.model.js";
import MaterializedBalance from "../models/materializedBalance.model.js";
import OutboxEvent from "../models/outboxEvent.model.js";
import BatchPaymentPosting, { BATCH_POSTING_INDEXES } from "../models/batchPaymentPosting.model.js";
import { AppError } from "../errors/AppError.js";
import logger from "../config/logger.js";

/**
 * Fail-closed ledger integrity gate (permanent posting protection, owner 2026-12-29;
 * docs/design/BATCH_POSTING_PERMANENT_FIX.md 2.14). No ledger posting and no batch claim runs until:
 *  - the unique indexes the duplicate protection relies on are CONFIRMED from the server's index list
 *    (never assumed: autoIndex is off in production), and
 *  - the database runs a multi-document transaction (a replica set / sharded cluster).
 *
 * Index ownership: the outbox and the batch posting state are account-owned and new, so their unique
 * indexes are created here
 * (idempotent; outbox eventKey, batchPaymentPostings postingKey and batch+payment). The GL {tenantId, docNo} and balance indexes are only VERIFIED: they belong to the ledger
 * tenancy migration (scripts/migrations/ledger-tenancy.js --create-indexes); Model.init() builds them
 * only where autoIndex is on (development, staging, tests). A missing one keeps posting closed (503).
 *
 * Confirmation is cached once it succeeds. Until then it is re-checked on demand, at most once per
 * LEDGER_GATE_RECHECK_MS (default 15 s), so a database that becomes ready is picked up without a restart.
 */

export const REQUIRED_LEDGER_INDEXES = [
  { model: () => GLTransaction, key: { tenantId: 1, docNo: 1 }, create: false },
  {
    model: () => MaterializedBalance,
    key: { tenantId: 1, memberId: 1, accountCode: 1, bucket: 1, year: 1, ledgerDomain: 1 },
    create: false,
  },
  { model: () => OutboxEvent, key: { eventKey: 1 }, create: true },
  // protocol-2 batch posting state (account-owned, new): created here, like the outbox
  ...BATCH_POSTING_INDEXES.map((ix) => ({ model: () => BatchPaymentPosting, key: ix.key, create: true, name: ix.options.name })),
];

let state = { ready: false, checkedAt: 0, reason: "not checked", transactions: null, missingIndexes: null };
let pending = null;

function recheckMs() {
  const n = Number(process.env.LEDGER_GATE_RECHECK_MS);
  return Number.isFinite(n) && n >= 0 ? n : 15000;
}

function sameKey(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function confirmIndexes() {
  const missing = [];
  for (const spec of REQUIRED_LEDGER_INDEXES) {
    const Model = spec.model();
    // Model.init() honours autoIndex (builds schema indexes only where it is on) and creates the
    // collection; it never builds an index in production.
    await Model.init();
    if (spec.create) await Model.collection.createIndex(spec.key, { unique: true, ...(spec.name ? { name: spec.name } : {}) });
    let list = [];
    try {
      list = await Model.collection.indexes();
    } catch (e) {
      if (e?.codeName !== "NamespaceNotFound" && e?.code !== 26) throw e;
    }
    const ok = list.some((i) => i.unique === true && sameKey(i.key, spec.key) && !i.partialFilterExpression);
    if (!ok) missing.push(`${Model.collection.collectionName}:${Object.keys(spec.key).join("_")}`);
  }
  return missing;
}

async function confirmTransactions() {
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(
      async () => {
        await OutboxEvent.findOne({ _id: null }).session(session).lean();
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" },
    );
    return true;
  } catch (err) {
    if (err?.code === 20 || /Transaction numbers are only allowed/i.test(err?.message || "")) return false;
    throw err;
  } finally {
    await session.endSession();
  }
}

async function runCheck() {
  try {
    const transactions = await confirmTransactions();
    const missingIndexes = await confirmIndexes();
    const ready = transactions && missingIndexes.length === 0;
    const reason = ready
      ? "confirmed"
      : !transactions
        ? "transactions unavailable"
        : `unique index missing: ${missingIndexes.join(", ")}`;
    state = { ready, checkedAt: Date.now(), reason, transactions, missingIndexes };
    if (ready) logger.info({ gate: "ledger-integrity" }, "Ledger integrity confirmed (unique indexes + transactions)");
    else logger.error({ gate: "ledger-integrity", alert: "LEDGER_INTEGRITY_UNCONFIRMED", reason }, "Ledger posting closed");
  } catch (err) {
    state = { ...state, ready: false, checkedAt: Date.now(), reason: `check failed: ${err?.codeName || err?.name || "error"}` };
    logger.error({ gate: "ledger-integrity", alert: "LEDGER_INTEGRITY_UNCONFIRMED", err: err?.message }, "Ledger integrity check failed");
  }
  return state.ready;
}

/** @returns {Promise<boolean>} true once the indexes and transactions are confirmed */
export async function ensureLedgerIntegrity({ force = false } = {}) {
  if (state.ready) return true;
  if (!force && state.checkedAt && Date.now() - state.checkedAt < recheckMs()) return false;
  if (!pending) pending = runCheck().finally(() => (pending = null));
  return pending;
}

/** Throws 503 (nothing written) unless the gate is confirmed. */
export async function assertLedgerIntegrity() {
  if (await ensureLedgerIntegrity()) return;
  if (state.transactions === false) {
    throw new AppError("Ledger transactions are unavailable: nothing was posted", 503, "LEDGER_TRANSACTIONS_UNAVAILABLE");
  }
  throw new AppError(
    "Ledger integrity is not confirmed (required unique indexes): nothing was posted",
    503,
    "LEDGER_INTEGRITY_UNCONFIRMED",
    { reason: state.reason },
  );
}

export function ledgerIntegrityState() {
  return { ...state };
}

/** Tests only. */
export function resetLedgerIntegrityGate() {
  state = { ready: false, checkedAt: 0, reason: "not checked", transactions: null, missingIndexes: null };
  pending = null;
}
