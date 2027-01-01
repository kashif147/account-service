import mongoose from "mongoose";
import logger from "./logger.js";
import Payment from "../models/payment.model.js";
import Refund from "../models/refund.model.js";

export async function connectDB(
  uri = process.env.MONGODB_URI ||
    process.env.MONGO_URI ||
    "mongodb://localhost:27017/account-service",
  { autoIndex = process.env.NODE_ENV !== "production" } = {},
) {
  // Parse pool size from environment variables with sensible defaults
  const maxPoolSize = parseInt(process.env.MONGODB_MAX_POOL_SIZE || "150", 10);
  const minPoolSize = parseInt(process.env.MONGODB_MIN_POOL_SIZE || "20", 10);
  const maxIdleTimeMS = parseInt(process.env.MONGODB_MAX_IDLE_TIME_MS || "30000", 10);

  await mongoose.connect(uri, {
    serverSelectionTimeoutMS: 10000,
    autoIndex,
    maxPoolSize,
    minPoolSize,
    maxIdleTimeMS,
  });
  
  logger.info(
    { 
      db: mongoose.connection.name,
      maxPoolSize,
      minPoolSize,
      maxIdleTimeMS,
    },
    "Mongo connected with connection pool configuration"
  );

  try {
    const { default: BatchDetail } = await import("../models/batch.detail.model.js");
    await Promise.allSettled([
      Payment.init(),
      Refund.init(),
      BatchDetail.init(),
    ]);
    logger.info("Models initialized (indexes ensured)");
  } catch (e) {
    logger.warn({ err: e.message }, "Model init failed");
  }
  // P5 S3 replay store: the unique (caller, nonce) index IS the replay check and the TTL index
  // bounds the collection, so they are created explicitly - Model.init() builds nothing when
  // autoIndex is off (NODE_ENV=production). New, account-owned collection; idempotent.
  try {
    const { default: ServiceAuthNonce } = await import("../models/serviceAuthNonce.model.js");
    await ServiceAuthNonce.createIndexes();
    logger.info({ collection: "serviceAuthNonces" }, "Service-auth nonce indexes ensured");
  } catch (e) {
    logger.warn({ err: e.message, collection: "serviceAuthNonces" }, "Service-auth nonce index creation failed");
  }
  // Persistent idempotency keys (Manual Payment Entry): the unique (tenantId, scope, key) index is
  // what refuses a second claim, so it is created explicitly like the nonce store above. Until it
  // is confirmed, add-profile refuses (503) instead of accepting submissions without it.
  try {
    const { ensureIdempotencyIndexes } = await import("../models/idempotencyRecord.model.js");
    const ok = await ensureIdempotencyIndexes();
    logger.info({ collection: "idempotencyRecords", uniqueIndexConfirmed: ok }, "Idempotency record indexes ensured");
  } catch (e) {
    logger.warn({ err: e.message, collection: "idempotencyRecords" }, "Idempotency record index creation failed");
  }
  // Batch creation's duplicate guard: partial unique {tenantId, idempotencyKey} on batchdetails.
  // Until it is confirmed, POST /batch-details refuses (503).
  try {
    const { ensureBatchIdempotencyIndex } = await import("../models/batch.detail.model.js");
    const ok = await ensureBatchIdempotencyIndex();
    logger.info({ collection: "batchdetails", uniqueIndexConfirmed: ok }, "Batch idempotency index ensured");
  } catch (e) {
    logger.warn({ err: e.message, collection: "batchdetails" }, "Batch idempotency index creation failed");
  }
  // Event-cancellation refunds' duplicate guard (P0, 2026-12-31): unique {tenantId, eventCancellationKey} on
  // refunds. Until it is confirmed the events.event.cancelled.v1 consumer refunds nothing (message retried).
  try {
    const { ensureEventCancellationRefundIndex } = await import("../models/refund.model.js");
    const ok = await ensureEventCancellationRefundIndex();
    logger.info({ collection: "refunds", uniqueIndexConfirmed: ok }, "Event-cancellation refund key index ensured");
    const { ensureEventRefundJobIndexes } = await import("../models/eventRefundJob.model.js");
    const jobsOk = await ensureEventRefundJobIndexes();
    logger.info({ collection: "eventrefundjobs", uniqueIndexConfirmed: jobsOk }, "Event refund job indexes ensured");
  } catch (e) {
    logger.warn({ err: e.message, collection: "refunds" }, "Event-cancellation refund key index creation failed");
  }
  // Membership invoice jobs (D5, 2027-01-01): unique {tenantId, invoiceKey}. Until it is confirmed the
  // members.subscription.current.updated.v1 consumer keeps the message unacknowledged (intake retries).
  try {
    const { ensureMemberInvoiceJobIndexes } = await import("../models/memberInvoiceJob.model.js");
    const ok = await ensureMemberInvoiceJobIndexes();
    logger.info({ collection: "memberinvoicejobs", uniqueIndexConfirmed: ok }, "Member invoice job indexes ensured");
  } catch (e) {
    logger.warn({ err: e.message, collection: "memberinvoicejobs" }, "Member invoice job index creation failed");
  }
  // Ledger integrity gate (design 2.14): confirmed at startup so a missing unique index or missing
  // transaction support is alerted before the first posting; posting and batch claims stay closed (503)
  // until it is confirmed, and it is re-checked on demand.
  try {
    const { ensureLedgerIntegrity, ledgerIntegrityState } = await import("../services/ledgerIntegrityGate.service.js");
    const ok = await ensureLedgerIntegrity({ force: true });
    logger.info({ gate: "ledger-integrity", confirmed: ok, reason: ledgerIntegrityState().reason }, "Ledger integrity gate checked at startup");
  } catch (e) {
    logger.warn({ err: e.message, gate: "ledger-integrity" }, "Ledger integrity startup check failed");
  }
  return mongoose.connection;
}

// // If you want to force index sync at boot (helpful in dev/staging):
// await Promise.all([
//   (await import("../models/coa.model.js")).default.init(),
//   (await import("../models/glTransaction.model.js")).default.init(),
//   (await import("../models/materializedBalance.model.js")).default.init()
// ]);

export async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
    logger.info("Mongo disconnected");
  }
}
