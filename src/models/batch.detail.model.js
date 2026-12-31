import mongoose from "mongoose";

export const BATCH_DETAIL_TYPES = [
  "cheque",
  "deduction",
  "other",
  "Standing Order",
];

const BatchDetailSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: false,
      index: true,
    },
    type: {
      type: String,
      enum: BATCH_DETAIL_TYPES,
      required: true,
      index: true,
    },
    batchDate: {
      type: Date,
      required: true,
      index: true,
    },
    paymentDate: {
      type: Date,
      required: true,
    },
    workLocation: {
      type: String,
      trim: true,
      default: null,
    },
    bank: {
      type: String,
      trim: true,
      default: null,
    },
    batchStatus: {
      type: String,
      trim: true,
      default: "pending",
    },
    queuedBy: {
      type: String,
      default: null,
      index: true,
    },
    queuedAt: {
      type: Date,
      default: null,
    },
    processingStartedAt: {
      type: Date,
      default: null,
    },
    processingCompletedAt: {
      type: Date,
      default: null,
    },
    // Set when processing failed after posting began (P0 containment, 2026-12-29) and never cleared:
    // some of the batch's payments may be in the ledger, and batch postings carry no per-payment key,
    // so the batch is never processed again (re-queue refused, job claim excluded).
    processingFailedAt: {
      type: Date,
      default: null,
    },
    // Interrupted-processing containment (P0, owner 2026-12-29). Each claim of a batch for processing
    // carries its own id; every write of the worker is conditional on it, so a worker whose batch was
    // classified as interrupted cannot post on or overwrite the classification.
    processingClaimId: { type: String, default: null },
    // last payment progress of the current claim (set at claim, bumped after every posted payment)
    processingProgressAt: { type: Date, default: null },
    // set (conditionally on the claim) just before the first payment is posted
    postingStartedAt: { type: Date, default: null },
    processingFailureReason: { type: String, default: null },
    processingInterruptedAt: { type: Date, default: null },
    // a failed batch whose ledger entries finance has to review (never cleared automatically)
    requiresReconciliation: { type: Boolean, default: false },
    // posting protocol of this batch's processing (null = never claimed by protocol-2 code). Protocol 2:
    // one transaction per payment with its durable posting state (batchPaymentPostings), the claim fence
    // and a deterministic docNo (services/batch.posting.v2.service.js). Set when processing starts.
    postingProtocol: { type: Number, default: null },
    // refused before any posting started (batch.validation.service.js): own status "validation_failed",
    // no processingFailedAt marker; finance may reset it to pending once nothing posted is established
    // guarded automatic recovery of interrupted protocol-2 batches (batch.guardedRecovery.service.js):
    // persisted attempt count, delayed retry, history (no member data)
    recoveryAttempts: { type: Number, default: 0 },
    recoveryState: { type: String, default: null },
    recoveryNotBefore: { type: Date, default: null },
    recoveryLastReason: { type: String, default: null },
    recoveryHistory: {
      type: [{ _id: false, at: Date, attempt: Number, cause: String, outcome: String }],
      default: [],
    },
    // batch maintenance (batchMaintenanceGuard.model.js): the stamp of the lock that holds this batch. While it is
    // set no write of the current code applies to the batch (the fence below); set and cleared only by the
    // maintenance procedure through the raw driver
    maintenanceLockId: { type: String, default: null },
    // token of the request that queued this batch: an uncertain commit of the queueing is resolved by it
    queueRequestId: { type: String, default: null },
    // proposal A: audit of a queued batch returned to pending by the maintenance procedure (raw driver only)
    maintenanceRequeues: {
      type: [
        {
          _id: false,
          at: Date,
          by: String,
          reason: String,
          lockId: String,
          fromStatus: String,
          toStatus: String,
          priorQueuedAt: Date,
          priorQueuedBy: String,
          priorQueueRequestId: String,
          evidence: String,
        },
      ],
      default: undefined,
    },
    validationFailedAt: { type: Date, default: null },
    validationFailureCode: { type: String, default: null },
    validationResets: {
      type: [
        {
          _id: false,
          at: Date,
          by: String,
          reason: String,
          code: String,
          failureReason: String,
          failedAt: Date,
        },
      ],
      default: [],
    },
    // written ahead: one entry per payment, with the docNo it is posted under, recorded (conditionally on
    // the claim) BEFORE it is posted. Whether it reached the ledger is looked up by docNo (the
    // classification does so); these are the references finance reconciles with.
    postingRefs: {
      type: [
        {
          _id: false,
          index: Number,
          rowIndex: Number,
          membershipNumber: String,
          amount: Number,
          docNo: String,
          claimId: String,
          recordedAt: Date,
        },
      ],
      default: undefined,
    },
    totalTransactions: {
      type: Number,
      default: 0,
    },
    processedTransactions: {
      type: Number,
      default: 0,
    },
    failedTransactions: {
      type: Number,
      default: 0,
    },
    referenceNumber: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
      index: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    comments: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    fileBlobPath: { type: String, default: null, trim: true },
    fileUrl: { type: String, default: null, trim: true },
    fileName: { type: String, default: null, trim: true, maxlength: 500 },
    fileContentType: { type: String, default: null, trim: true },
    batchPayments: [
      {
        profileId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Profile",
          required: true,
        },
        membershipNumber: { type: String, required: true, trim: true },
        forename: { type: String, default: null, trim: true },
        surname: { type: String, default: null, trim: true },
        fullName: { type: String, default: null, trim: true },
        dateOfBirth: { type: Date, default: null },
        gender: { type: String, default: null, trim: true },
        personalEmail: { type: String, default: null, trim: true },
        workEmail: { type: String, default: null, trim: true },
        mobileNumber: { type: String, default: null, trim: true },
        fullAddress: { type: String, default: null, trim: true },
        workLocation: { type: String, default: null, trim: true },
        grade: { type: String, default: null, trim: true },
        primarySection: { type: String, default: null, trim: true },
        valueAddedServices: { type: Boolean, default: false },
        // Manual Payment Entry only: the request's idempotency key. add-profile pushes an entry
        // only when no entry of the batch carries the same key (atomic, one document).
        idempotencyKey: { type: String, default: undefined },
        // Manual Payment Entry only (Option B, 2026-12-29): when and by whom (user id) it was added,
        // so the drawer can show recent entries; entries added before carry neither.
        addedAt: { type: Date, default: undefined },
        addedBy: { type: String, default: undefined },
        fileRow: {
          membershipNumber: { type: String, default: null, trim: true },
          lastName: { type: String, default: null, trim: true },
          firstName: { type: String, default: null, trim: true },
          fullName: { type: String, default: null, trim: true },
          valueForPeriodSelected: { type: Number, default: null },
          rowIndex: { type: Number, default: null },
        },
      },
    ],
    batchExceptions: [
      {
        profileId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Profile",
          required: false,
        },
        /** Resolved membership (CRM) — not the file ref; may be empty when unlinked */
        membershipNumber: { type: String, required: false, default: null, trim: true },
        lastName: { type: String, default: null, trim: true },
        firstName: { type: String, default: null, trim: true },
        fullName: { type: String, default: null, trim: true },
        valueForPeriodSelected: { type: Number, default: null },
        rowIndex: { type: Number, default: null },
        fileRow: {
          membershipNumber: { type: String, default: null, trim: true },
          lastName: { type: String, default: null, trim: true },
          firstName: { type: String, default: null, trim: true },
          fullName: { type: String, default: null, trim: true },
          valueForPeriodSelected: { type: Number, default: null },
          rowIndex: { type: Number, default: null },
        },
      },
    ],
    createdBy: {
      type: String,
      required: true,
      index: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    // Duplicate protection for batch creation (P0 fix, 2026-12-28): the creating request's
    // idempotency key and a hash of what it asked for (see createBatchDetail). Unique per tenant
    // through the partial index below; batches created before the fix carry neither.
    idempotencyKey: { type: String, default: undefined },
    idempotencyFingerprint: { type: String, default: undefined },
    // File import of a batch created with a file (P0 fix, 2026-12-28): "importing" from creation
    // until the import ends ("completed" / "failed"). A repeat of the creating request reports
    // success only for "completed" (see createBatchDetail). Batches without a file carry neither.
    fileImportStatus: {
      type: String,
      enum: ["importing", "completed", "failed"],
      default: undefined,
    },
    fileImportStartedAt: { type: Date, default: undefined },
  },
  {
    timestamps: true,
    collection: "batchdetails",
  }
);

BatchDetailSchema.index({ tenantId: 1, isDeleted: 1 });
BatchDetailSchema.index({ type: 1, batchDate: -1 });

export const BATCH_IDEMPOTENCY_INDEX = {
  key: { tenantId: 1, idempotencyKey: 1 },
  options: {
    name: "tenant_idempotencyKey_unique",
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  },
};
BatchDetailSchema.index(BATCH_IDEMPOTENCY_INDEX.key, BATCH_IDEMPOTENCY_INDEX.options);

// Maintenance fence (owner 2026-12-30): every write of this model carries "no maintenance stamp" in its own
// filter, so the stamp and any write to the same batch are ordered by the database (document-level atomicity,
// also inside a transaction: the claim fence that opens each payment's posting transaction is such a write). A
// stamped batch therefore takes no write from this code, however it was read. Inserts have no filter: creation
// is guarded by the maintenance guard transaction (batch.maintenance.service.js). The maintenance procedure
// itself writes through the raw driver (BatchDetail.collection), which this does not touch.
export const MAINTENANCE_FENCE = Object.freeze({ maintenanceLockId: null });
const FENCED_QUERY_WRITES = ["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "findOneAndDelete", "replaceOne", "deleteOne", "deleteMany"];
BatchDetailSchema.pre(FENCED_QUERY_WRITES, { query: true, document: false }, function fence() {
  this.where(MAINTENANCE_FENCE);
});
BatchDetailSchema.pre("save", function fenceSave() {
  if (this.isNew) {
    // a new batch is created only inside a guarded entry (withBatchEntryGuard), so creation commits only while
    // no maintenance has begun
    if (!this.$session()?.batchEntryGuarded) {
      throw new Error("a batch is created only inside the batch maintenance guard (withBatchEntryGuard)");
    }
    return;
  }
  // an update of an existing batch: mongoose adds $where to the update's filter (no match: DocumentNotFoundError)
  this.$where = { ...(this.$where || {}), ...MAINTENANCE_FENCE };
});
// document-level updateOne / deleteOne build the same fenced query (query middleware above); refuse paths that
// would bypass the fence or the guard
BatchDetailSchema.pre("bulkWrite", function refuseBulk() {
  throw new Error("BatchDetail.bulkWrite is not allowed: it would bypass the maintenance fence");
});
BatchDetailSchema.pre("insertMany", function refuseInsertMany() {
  throw new Error("BatchDetail.insertMany is not allowed: a batch is created only inside the maintenance guard");
});

const BatchDetail = mongoose.model("BatchDetail", BatchDetailSchema);
export default BatchDetail;

// Fail-closed readiness, as for idempotencyRecords: the partial unique index IS the duplicate
// check for batch creation, and autoIndex is off in production, so createBatchDetail refuses (503)
// until ensureBatchIdempotencyIndex() has created it and confirmed it from the server's index list.
let batchIndexReady = false;
let batchIndexPending = null;
export function isBatchIdempotencyIndexReady() {
  return batchIndexReady;
}
export async function ensureBatchIdempotencyIndex() {
  if (batchIndexReady) return true;
  if (!batchIndexPending) {
    batchIndexPending = (async () => {
      await BatchDetail.collection.createIndex(BATCH_IDEMPOTENCY_INDEX.key, BATCH_IDEMPOTENCY_INDEX.options);
      const idx = await BatchDetail.collection.indexes();
      batchIndexReady = idx.some(
        (i) =>
          i.unique === true &&
          JSON.stringify(i.key) === JSON.stringify(BATCH_IDEMPOTENCY_INDEX.key) &&
          i.partialFilterExpression?.idempotencyKey?.$type === "string",
      );
      return batchIndexReady;
    })().finally(() => {
      batchIndexPending = null;
    });
  }
  return batchIndexPending;
}
