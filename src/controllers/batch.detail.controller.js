import crypto from "node:crypto";
import mongoose from "mongoose";
import { v4 as uuidv4 } from "uuid";
import BatchDetail, {
  BATCH_DETAIL_TYPES,
  ensureBatchIdempotencyIndex,
  isBatchIdempotencyIndexReady,
} from "../models/batch.detail.model.js";
import User from "../models/user.model.js";
import {
  enrichBatchDetailWithProfiles,
  findProfileByMembershipNumber,
} from "../services/profileUpstream.client.js";
import * as azureBlob from "../services/azure.blob.service.js";
import * as batchPaymentProcess from "../services/batch.payment.process.service.js";
import { enrichBatchDetailWithMembershipStatus } from "../services/batch.membershipStatus.service.js";
import logger from "../config/logger.js";
import { publisher } from "../rabbitMQ/index.js";
import { ensureLedgerIntegrity } from "../services/ledgerIntegrityGate.service.js";
import {
  BatchMaintenanceError,
  OUTCOME_UNCERTAIN_CODE,
  isStamped,
  isUncertainCommit,
  maintenanceRefusal,
  readMaintenanceState,
  withBatchEntryGuard,
} from "../services/batch.maintenance.service.js";
import { BATCH_VALIDATION_FAILED, findPostedTraces } from "../services/batch.validation.service.js";
import IdempotencyRecord, {
  ensureIdempotencyIndexes,
  isIdempotencyStoreReady,
} from "../models/idempotencyRecord.model.js";

/**
 * Trusted tenant for this request: set by ensureAuthenticated and re-pinned by
 * tenantContextWarn. Never read from body/query. Missing => the caller is rejected.
 */
function trustedTenantId(req) {
  const tid = req.tenantId || req.ctx?.tenantId || null;
  return tid ? String(tid) : null;
}

function rejectMissingTenant(res) {
  return res.status(401).json({
    success: false,
    message: "Tenant context required",
  });
}

async function loadBatchDetailEnriched(batchDetailId, req, tenantId) {
  if (!tenantId) return null;
  const batch = await BatchDetail.findOne({
    _id: batchDetailId,
    tenantId,
    isDeleted: false,
  }).lean();
  if (!batch) return null;
  return enrichBatchDetailWithProfiles(batch, req);
}

async function resolveCreatedByName(createdBy, tenantId) {
  if (!createdBy || createdBy === "unknown") return createdBy;
  const user = await User.findOne({ userId: createdBy, tenantId })
    .select("userFullName")
    .lean();
  return user?.userFullName || createdBy;
}

function enrichBatchWithDownloadUrl(batch, expiryMinutes = 60) {
  if (!batch) return batch;

  if (!batch.fileBlobPath || !azureBlob.isConfigured) {
    return { ...batch, fileUrl: null };
  }

  try {
    const sasUrl = azureBlob.generateDownloadUrl(
      batch.fileBlobPath,
      expiryMinutes
    );
    return { ...batch, fileUrl: sasUrl };
  } catch (err) {
    logger.warn({ err: err.message }, "[BatchDetail] SAS URL generation failed");
    return { ...batch, fileUrl: null };
  }
}

/**
 * What a batch-creation request asks for, as one hash: the batch fields as resolved below and the
 * uploaded file's content. The same idempotency key with any other value is refused (409).
 */
function batchCreateFingerprint(fields, fileBuffer) {
  const fileSha256 = fileBuffer ? crypto.createHash("sha256").update(fileBuffer).digest("hex") : null;
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([
      fields.type, fields.batchDate, fields.paymentDate, fields.referenceNumber, fields.workLocation,
      fields.bank, fields.description, fields.comments, fileSha256,
    ]))
    .digest("hex");
}

// An import still marked "importing" after this long is taken to have stopped (service restart or
// crash during the import); a repeat of the creating request may then run it again.
export const BATCH_IMPORT_STALE_MS = 10 * 60 * 1000;

/**
 * Import the uploaded file into the batch and record the outcome on it. The import replaces the
 * batch's payments and exceptions as a whole (never appends), so running it again with the same file
 * cannot duplicate imported records. true when it completed.
 */
async function importBatchFile(batchId, tenantId, buffer, req) {
  try {
    const doc = await BatchDetail.findOne({ _id: batchId, tenantId });
    await batchPaymentProcess.processBatchDetailWithBuffer(doc, buffer, tenantId, req);
    await BatchDetail.updateOne({ _id: batchId, tenantId }, { $set: { fileImportStatus: "completed" } });
    return true;
  } catch (err) {
    logger.error({ err: err.message }, "[BatchDetail] file processing error");
    await BatchDetail.updateOne({ _id: batchId, tenantId }, { $set: { fileImportStatus: "failed" } }).catch(() => {});
    return false;
  }
}

async function replayedBatch(res, batchId, tenantId, message, extra = {}) {
  const saved = await BatchDetail.findOne({ _id: batchId, tenantId }).lean();
  const createdByName = await resolveCreatedByName(saved.createdBy, tenantId);
  return res.status(200).json({
    message,
    replayed: true,
    ...extra,
    data: enrichBatchWithDownloadUrl({ ...saved, createdBy: createdByName }),
  });
}

/**
 * A repeat of a key this tenant already used. Same request: the same batch (200, replayed) - but
 * only once its file import has completed; an import still running is 503
 * BATCH_IMPORT_IN_PROGRESS, and a failed or stopped one is run again with this request's file
 * (the same file: the fingerprint includes its content) and reported as it ends. Other details: 409.
 */
/** What a batch-creation key created (for its 409s): the CRM keeps the key until it knows. */
function batchKeyOutcome(existing) {
  return {
    applied: true,
    batchId: String(existing._id),
    referenceNumber: existing.referenceNumber ?? null,
    type: existing.type ?? null,
    isDeleted: Boolean(existing.isDeleted),
    fileImportStatus: existing.fileImportStatus ?? null,
  };
}

async function respondToRepeatedBatchKey(res, existing, fingerprint, tenantId, req) {
  if (existing.isDeleted || existing.idempotencyFingerprint !== fingerprint) {
    return res.status(409).json({
      success: false,
      code: "IDEMPOTENCY_KEY_REUSED",
      keyOutcome: batchKeyOutcome(existing),
      message: existing.isDeleted
        ? "This idempotency key belongs to a batch that has since been deleted; nothing was created."
        : "This idempotency key was already used to create a batch with different details; nothing was created.",
    });
  }
  const status = existing.fileImportStatus;
  if (!status || status === "completed") {
    return replayedBatch(res, existing._id, tenantId, "Batch was already created (same idempotency key); not created again.");
  }
  const startedAt = existing.fileImportStartedAt ? new Date(existing.fileImportStartedAt).getTime() : 0;
  const running = status === "importing" && Date.now() - startedAt < BATCH_IMPORT_STALE_MS;
  if (running) {
    return res.status(503).json({
      success: false,
      code: "BATCH_IMPORT_IN_PROGRESS",
      message: "This batch was created and its file is still being imported. Nothing new was created; try again shortly.",
    });
  }
  // Manual Payment Entry payments added since are kept by the re-run (processBatchDetailWithBuffer
  // replaces only the imported rows)
  if (existing.batchStatus !== "pending" || !req.file?.buffer) {
    return res.status(409).json({
      success: false,
      code: "BATCH_IMPORT_INCOMPLETE",
      keyOutcome: batchKeyOutcome(existing),
      message: "This batch was created, but its file import did not complete and the batch can no longer be re-imported here. Nothing was created; open the batch from the list.",
    });
  }
  // claim the re-run: only one request moves the batch from this state back to "importing"
  const claimed = await BatchDetail.findOneAndUpdate(
    {
      _id: existing._id,
      tenantId,
      isDeleted: false,
      batchStatus: "pending",
      fileImportStatus: status,
      fileImportStartedAt: existing.fileImportStartedAt ?? null,
    },
    { $set: { fileImportStatus: "importing", fileImportStartedAt: new Date() } },
    { new: true },
  ).lean();
  if (!claimed) {
    return res.status(503).json({
      success: false,
      code: "BATCH_IMPORT_IN_PROGRESS",
      message: "This batch was created and its file is still being imported. Nothing new was created; try again shortly.",
    });
  }
  const ok = await importBatchFile(existing._id, tenantId, req.file.buffer, req);
  if (!ok) {
    return res.status(502).json({
      success: false,
      code: "BATCH_IMPORT_FAILED",
      message: "This batch was created earlier, but its file could not be imported. No second batch was created; try again later or open the batch from the list.",
    });
  }
  return replayedBatch(
    res,
    existing._id,
    tenantId,
    "Batch was already created (same idempotency key); its file import has now been completed.",
    { fileImportResumed: true },
  );
}

export async function createBatchDetail(req, res) {
  try {
    const type = req.body?.type || req.query?.type;
    const batchDate =
      req.body?.batchDate ||
      req.body?.date ||
      req.query?.batchDate ||
      req.query?.date;
    const paymentDate = req.body?.paymentDate || req.query?.paymentDate;
    const referenceNumber =
      req.body?.referenceNumber || req.query?.referenceNumber;
    const description = (
      req.body?.description ||
      req.query?.description ||
      ""
    ).trim();
    const comments = (req.body?.comments || req.query?.comments || "").trim();
    const workLocation =
      (
        req.body?.workLocation ||
        req.body?.bankName ||
        req.query?.workLocation ||
        ""
      ).trim() || null;
    const bank = (req.body?.bank || req.query?.bank || "").trim() || null;

    if (!type)
      return res
        .status(400)
        .json({ success: false, message: "type is required" });
    if (!batchDate)
      return res.status(400).json({
        success: false,
        message: "batchDate (or date) is required",
      });
    if (!paymentDate)
      return res
        .status(400)
        .json({ success: false, message: "paymentDate is required" });
    if (!referenceNumber)
      return res
        .status(400)
        .json({ success: false, message: "referenceNumber is required" });
    if ((type === "deduction" || type === "Standing Order") && !workLocation)
      return res.status(400).json({
        success: false,
        message:
          "workLocation (or bank name for standing orders) is required for this batch type",
      });
    if (type === "cheque" && !bank)
      return res.status(400).json({
        success: false,
        message: "bank is required when type is cheque",
      });

    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const createdBy =
      req.user?.userId || req.user?.id || req.user?.sub || "unknown";

    // Duplicate protection (P0 fix, 2026-12-28), before any side effect (blob upload, create). The
    // key is read from the body only (the fields above also fall back to the query string).
    const keyBody = req.body || {};
    if (checkIdempotencyKey(keyBody)) {
      return res.status(400).json({
        success: false,
        code: "IDEMPOTENCY_KEY_REQUIRED",
        message:
          "idempotencyKey is required: 8-128 letters, digits or . _ : - , one per new batch, reused only to retry that same batch.",
      });
    }
    const idempotencyKey = keyBody.idempotencyKey;
    const indexReady =
      isBatchIdempotencyIndexReady() || (await ensureBatchIdempotencyIndex().catch(() => false));
    if (!indexReady) {
      return res.status(503).json({
        success: false,
        code: "IDEMPOTENCY_STORE_UNAVAILABLE",
        message: "Batches cannot be created right now (duplicate protection is not ready). Nothing was saved; try again shortly.",
      });
    }
    const idempotencyFingerprint = batchCreateFingerprint(
      {
        type,
        batchDate: String(batchDate),
        paymentDate: String(paymentDate),
        referenceNumber: String(referenceNumber).trim(),
        workLocation,
        bank,
        description,
        comments,
      },
      req.file?.buffer || null,
    );
    const earlier = await BatchDetail.findOne({ tenantId, idempotencyKey }).lean();
    if (earlier) {
      return respondToRepeatedBatchKey(res, earlier, idempotencyFingerprint, tenantId, req);
    }
    if (!confirmsPossibleDuplicate(keyBody)) {
      const batchDay = new Date(batchDate);
      const paymentDay = new Date(paymentDate);
      const similar =
        Number.isNaN(batchDay.getTime()) || Number.isNaN(paymentDay.getTime())
          ? null
          : await BatchDetail.findOne(
              {
                tenantId,
                isDeleted: false,
                // never this request's own key: a concurrent twin of this request is a repeat (answered
                // on the unique index below), not a possible duplicate
                idempotencyKey: { $ne: idempotencyKey },
                type,
                referenceNumber: { $regex: new RegExp(`^\\s*${escapeRegex(String(referenceNumber).trim())}\\s*$`, "i") },
                batchDate: batchDay,
                paymentDate: paymentDay,
              },
              { _id: 1, referenceNumber: 1, type: 1, createdAt: 1, createdBy: 1, batchStatus: 1 },
            )
              .sort({ createdAt: -1 })
              .lean();
      if (similar) {
        return res.status(409).json({
          success: false,
          code: "POSSIBLE_DUPLICATE",
          possibleDuplicate: {
            kind: "batch",
            batchId: String(similar._id),
            referenceNumber: similar.referenceNumber ?? null,
            type: similar.type ?? null,
            batchStatus: similar.batchStatus ?? null,
            createdAt: similar.createdAt ?? null,
            createdBy: similar.createdBy ? await resolveCreatedByName(similar.createdBy, tenantId) : null,
            createdByMe: similar.createdBy === createdBy,
          },
          message: "A batch with the same type, reference number and dates already exists. Nothing was created; confirm to create another.",
        });
      }
    }

    let fileBlobPath = null;
    let fileUrl = null;
    let fileName = null;
    let fileContentType = null;

    if (req.file && req.file.buffer) {
      fileName = req.file.originalname || "file";
      fileContentType = req.file.mimetype || "application/octet-stream";
      if (azureBlob.isConfigured) {
        const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
        const blobPath = `batch-details/${tenantId}/${uuidv4()}-${safeName}`;
        fileUrl = await azureBlob.uploadToBlob(
          blobPath,
          req.file.buffer,
          fileContentType,
          fileName
        );
        fileBlobPath = blobPath;
      }
    }

    let batch;
    try {
      // a guarded entry (batch maintenance): the batch is created only if no maintenance has begun by the
      // time it commits, including a request that was already in flight when it began
      [batch] = await withBatchEntryGuard((session) => BatchDetail.create([{
        tenantId,
        idempotencyKey,
        idempotencyFingerprint,
        type,
        batchDate: new Date(batchDate),
        paymentDate: new Date(paymentDate),
        workLocation,
        bank,
        batchStatus: "pending",
        referenceNumber: referenceNumber.trim(),
        description,
        comments,
        fileBlobPath,
        fileUrl,
        fileName,
        fileContentType,
        createdBy,
        ...(req.file && req.file.buffer
          ? { fileImportStatus: "importing", fileImportStartedAt: new Date() }
          : {}),
      }], { session }));
    } catch (err) {
      if (err instanceof BatchMaintenanceError) {
        if (fileBlobPath) logger.warn({ fileBlobPath }, "[BatchDetail] create refused (batch maintenance); uploaded file left unused");
        return maintenanceRefusal(res);
      }
      if (isUncertainCommit(err)) {
        // the create may or may not have committed: reconciled by its idempotency key, never assumed
        const landed = await BatchDetail.findOne({ tenantId, idempotencyKey }).read("primary").lean();
        if (landed) return respondToRepeatedBatchKey(res, landed, idempotencyFingerprint, tenantId, req);
        logger.warn({ fileBlobPath: fileBlobPath || null }, "[BatchDetail] create outcome uncertain and not found");
        return res.status(503).json({
          success: false,
          code: OUTCOME_UNCERTAIN_CODE,
          message: "The batch could not be confirmed as created. Submit again with the same request (same key): it is created at most once.",
        });
      }
      // A concurrent request with the same key created the batch first: the unique
      // {tenantId, idempotencyKey} index refused this one. Answer as for any repeat.
      if (err?.code === 11000 && err?.keyPattern?.idempotencyKey) {
        if (fileBlobPath) {
          logger.warn({ fileBlobPath }, "[BatchDetail] duplicate create refused; uploaded file left unused");
        }
        const winner = await BatchDetail.findOne({ tenantId, idempotencyKey }).lean();
        if (winner) return respondToRepeatedBatchKey(res, winner, idempotencyFingerprint, tenantId, req);
      }
      throw err;
    }

    if (req.file && req.file.buffer) {
      const imported = await importBatchFile(batch._id, tenantId, req.file.buffer, req);
      if (!imported) {
        const saved = await BatchDetail.findOne({
          _id: batch._id,
          tenantId,
        }).lean();
        const createdByName = await resolveCreatedByName(
          saved.createdBy,
          tenantId
        );
        const data = enrichBatchWithDownloadUrl({
          ...saved,
          createdBy: createdByName,
        });
        // the batch exists but its rows were not imported: never reported as a successful import
        // (the CRM keeps the key, so submitting again re-runs the import; see idempotency.md)
        return res.status(201).json({
          message: "Batch is created. File processing failed.",
          code: "BATCH_IMPORT_FAILED",
          replayed: false,
          data,
        });
      }
    }

    const saved = await BatchDetail.findOne({ _id: batch._id, tenantId }).lean();
    const createdByName = await resolveCreatedByName(saved.createdBy, tenantId);
    const data = enrichBatchWithDownloadUrl({
      ...saved,
      createdBy: createdByName,
    });
    return res.status(201).json({
      message: "Batch is created.",
      replayed: false,
      data,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] create error");
    if (error?.code === "BATCH_TRANSACTIONS_UNAVAILABLE") {
      return res.status(503).json({ success: false, code: error.code, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to create batch",
    });
  }
}

export async function deleteBatchDetail(req, res) {
  try {
    const { batchDetailId } = req.params;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);

    const filter = {
      _id: batchDetailId,
      tenantId,
      isDeleted: false,
      batchStatus: "pending",
      // never a batch whose processing failed (P0 containment): its ledger entries need review
      processingFailedAt: null,
    };

    // Mongo + Azure cannot share one transaction; we delete Mongo first and restore
    // the full document if blob removal throws (compensating "rollback").
    const deleted = await BatchDetail.findOneAndDelete(filter).lean();
    if (!deleted && (await isStamped(batchDetailId))) return maintenanceRefusal(res);

    if (deleted) {
      if (deleted.fileBlobPath && azureBlob.isConfigured) {
        try {
          await azureBlob.deleteBlobIfExists(deleted.fileBlobPath);
        } catch (err) {
          logger.error(
            {
              err: err.message,
              fileBlobPath: deleted.fileBlobPath,
              batchDetailId,
            },
            "[BatchDetail] blob delete failed; restoring batch document"
          );
          try {
            // the restored document keeps the stamp of a maintenance begun meanwhile (the fence then holds it)
            const m = await readMaintenanceState();
            await BatchDetail.collection.insertOne(m.lockId ? { ...deleted, maintenanceLockId: m.lockId } : deleted);
          } catch (restoreErr) {
            logger.error(
              {
                err: restoreErr.message,
                batchDetailId,
              },
              "[BatchDetail] blob delete failed and Mongo restore failed"
            );
            return res.status(500).json({
              success: false,
              message:
                "Deletion could not be completed. The batch record may be missing while the file may still exist; contact support.",
            });
          }
          return res.status(503).json({
            success: false,
            message:
              "File could not be removed from storage. The batch has been restored.",
          });
        }
      }
      return res.status(200).json({
        success: true,
        message: "Batch detail deleted",
      });
    }

    const any = await BatchDetail.findOne({ _id: batchDetailId, tenantId })
      .select("isDeleted tenantId batchStatus processingFailedAt processedTransactions totalTransactions")
      .lean();
    if (!any || any.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Batch detail not found",
      });
    }
    if (isFailedProcessing(any)) {
      return res.status(409).json(failedProcessingRefusal(any));
    }
    return res.status(400).json({
      success: false,
      message: `Batch can only be deleted while status is pending (current: ${any.batchStatus}).`,
      batchStatus: any.batchStatus,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] deleteBatchDetail");
    return res.status(500).json({
      success: false,
      message: "Failed to delete batch detail",
    });
  }
}

export async function getBatchDetailById(req, res) {
  try {
    const { batchDetailId } = req.params;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const batch = await loadBatchDetailEnriched(batchDetailId, req, tenantId);
    if (!batch) {
      return res
        .status(404)
        .json({ success: false, message: "Batch detail not found" });
    }
    const createdByName = await resolveCreatedByName(batch.createdBy, tenantId);
    const withStatus = await enrichBatchDetailWithMembershipStatus(batch, req);
    const data = enrichBatchWithDownloadUrl({
      ...withStatus,
      createdBy: createdByName,
    });
    return res.json({ data });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] getBatchDetailById");
    return res
      .status(500)
      .json({ success: false, message: "Failed to load batch detail" });
  }
}

/**
 * A batch's most recent Manual Payment Entry payments (Option B, 2026-12-29): lets the drawer show
 * whether an uncertain submission was added. Only entries added through Manual Payment Entry (they
 * carry an idempotency key); the key itself is never returned. Newest first; entries added before
 * this change have no addedAt and come last.
 */
export async function getRecentManualPayments(req, res) {
  try {
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const { batchDetailId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(batchDetailId)) {
      return res.status(404).json({ success: false, message: "Batch detail not found" });
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const batch = await BatchDetail.findOne(
      { _id: batchDetailId, tenantId, isDeleted: false },
      {
        batchStatus: 1,
        "batchPayments.idempotencyKey": 1,
        "batchPayments.membershipNumber": 1,
        "batchPayments.fullName": 1,
        "batchPayments.fileRow.fullName": 1,
        "batchPayments.fileRow.valueForPeriodSelected": 1,
        "batchPayments.addedAt": 1,
        "batchPayments.addedBy": 1,
      },
    ).lean();
    if (!batch) {
      return res.status(404).json({ success: false, message: "Batch detail not found" });
    }
    const me = String(req.user?.userId || req.user?.id || req.user?.sub || "");
    const manual = (batch.batchPayments || []).filter((p) => p?.idempotencyKey);
    const time = (p) => (p.addedAt ? new Date(p.addedAt).getTime() : -1);
    const recent = manual
      .map((p, i) => ({ p, i }))
      .sort((a, b) => time(b.p) - time(a.p) || b.i - a.i)
      .slice(0, limit)
      .map(({ p }) => p);
    const names = new Map();
    for (const id of new Set(recent.map((p) => p.addedBy).filter(Boolean))) {
      names.set(id, await resolveCreatedByName(id, tenantId));
    }
    return res.json({
      data: recent.map((p) => ({
        membershipNumber: p.membershipNumber ?? null,
        memberName: p.fullName || p.fileRow?.fullName || null,
        amountCents: Number.isSafeInteger(p.fileRow?.valueForPeriodSelected) ? p.fileRow.valueForPeriodSelected : null,
        addedAt: p.addedAt ?? null,
        addedBy: p.addedBy ? names.get(p.addedBy) ?? null : null,
        addedByMe: Boolean(me && p.addedBy === me),
      })),
      totalManualPayments: manual.length,
      batchStatus: batch.batchStatus ?? null,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] getRecentManualPayments");
    return res.status(500).json({ success: false, message: "Failed to load recent payments" });
  }
}

export async function getAllBatchDetails(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can access batch details",
      });
    }

    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 500;
    const skip = (page - 1) * limit;

    const query = { tenantId, isDeleted: false };
    // Option B (2026-12-29): `mine=1` lists only the caller's own batches; `summary=1` leaves out the
    // payment and exception rows (Create Batch Payment's "recently created" list)
    if (String(req.query.mine ?? "") === "1") {
      query.createdBy = String(req.user?.userId || req.user?.id || req.user?.sub || "") || "__no_caller__";
    }
    const summaryOnly = String(req.query.summary ?? "") === "1";

    const rawTypeFilter = req.query.batchType ?? req.query.type;
    if (rawTypeFilter) {
      const normalized = String(rawTypeFilter).trim();
      const typeAliases = {
        Deductions: "deduction",
        deductions: "deduction",
        DEDUCTIONS: "deduction",
        "standing order": "Standing Order",
        "Standing Orders": "Standing Order",
        StandingOrders: "Standing Order",
        STANDING_ORDER: "Standing Order",
      };
      const resolved = typeAliases[normalized] ?? normalized;
      if (BATCH_DETAIL_TYPES.includes(resolved)) {
        query.type = resolved;
      }
    }

    const [batches, total] = await Promise.all([
      BatchDetail.find(query, summaryOnly ? { batchPayments: 0, batchExceptions: 0, idempotencyKey: 0, idempotencyFingerprint: 0 } : undefined)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      BatchDetail.countDocuments(query),
    ]);

    const creatorIds = [
      ...new Set(batches.map((b) => b.createdBy).filter(Boolean)),
    ];
    const users = await User.find({
      userId: { $in: creatorIds },
      tenantId,
    })
      .select("userId userFullName")
      .lean();
    const userMap = new Map(users.map((u) => [u.userId, u.userFullName]));
    const batchesWithCreatorName = batches.map((b) => ({
      ...b,
      createdBy: userMap.get(b.createdBy) || b.createdBy,
    }));

    const batchesWithDownloadUrl = batchesWithCreatorName.map((b) =>
      enrichBatchWithDownloadUrl(b)
    );

    return res.json({
      data: batchesWithDownloadUrl,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] list error");
    return res
      .status(500)
      .json({ success: false, message: "Failed to list batch details" });
  }
}

export async function resolveBatchException(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can resolve batch exceptions",
      });
    }

    const { batchDetailId } = req.params;
    const { membershipNumber, exceptionMembershipNumber } = req.body || {};
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);

    const membershipNumberTrimmed =
      membershipNumber != null ? String(membershipNumber).trim() : "";
    const exceptionRefTrimmed =
      exceptionMembershipNumber != null
        ? String(exceptionMembershipNumber).trim()
        : "";

    if (!membershipNumberTrimmed) {
      return res.status(400).json({
        success: false,
        message:
          "membershipNumber is required (correct profile membership number)",
      });
    }
    if (!exceptionRefTrimmed) {
      return res.status(400).json({
        success: false,
        message:
          "exceptionMembershipNumber is required (reference number from batch exception row)",
      });
    }

    const batch = await BatchDetail.findOne({
      _id: batchDetailId,
      tenantId,
      isDeleted: false,
    });
    if (!batch) {
      return res.status(404).json({
        success: false,
        message: "Batch not found. Please check the batch ID.",
      });
    }
    // a failed batch's payments are what finance reconciles against: never changed (P0 containment)
    if (isFailedProcessing(batch)) {
      return res.status(409).json(failedProcessingRefusal(batch));
    }
    // only a pending batch's rows can change (P0, owner 2026-12-29); also enforced in the update below
    if (!isPendingBatchStatus(batch.batchStatus)) {
      return res.status(409).json(exceptionBatchNotPending(batch));
    }

    const exceptions = batch.batchExceptions || [];
    const refKey = (ex) =>
      String(ex?.fileRow?.membershipNumber ?? ex?.membershipNumber ?? "")
        .trim();
    const matchingExceptions = exceptions.filter(
      (ex) => refKey(ex) === exceptionRefTrimmed
    );
    if (matchingExceptions.length === 0) {
      return res.status(404).json({
        success: false,
        message: `There is no member with this membership number in batch exceptions. No exception found for "${exceptionRefTrimmed}".`,
      });
    }

    const { profile, lookupError } = await findProfileByMembershipNumber(
      req,
      membershipNumberTrimmed,
    );
    if (!profile) {
      return res.status(404).json({
        success: false,
        message: lookupError,
      });
    }

    const entries = [];
    for (const exceptionRow of matchingExceptions) {
      const fr = exceptionRow.fileRow || {};
      const fileRow = {
        membershipNumber:
          fr.membershipNumber ?? exceptionRow.membershipNumber,
        lastName: fr.lastName ?? exceptionRow.lastName,
        firstName: fr.firstName ?? exceptionRow.firstName,
        fullName: fr.fullName ?? exceptionRow.fullName,
        valueForPeriodSelected:
          fr.valueForPeriodSelected ?? exceptionRow.valueForPeriodSelected,
        rowIndex: fr.rowIndex ?? exceptionRow.rowIndex,
      };
      entries.push(batchPaymentProcess.buildBatchPaymentEntryFromProfile(profile, fileRow));
    }

    // One conditional update (P0, owner 2026-12-29): the rows move only if the batch is STILL pending,
    // not marked failed, not being imported, and still holds exactly these exceptions (so two
    // concurrent resolves of one exception move it once). Never a read-modify-save of the batch.
    const exceptionIds = matchingExceptions.map((ex) => ex._id).filter(Boolean);
    if (exceptionIds.length !== matchingExceptions.length) {
      return res.status(409).json({
        success: false,
        code: "BATCH_EXCEPTION_CHANGED",
        message: "This exception row cannot be identified. Nothing was changed; refresh the batch and try again.",
      });
    }
    const moved = await BatchDetail.updateOne(
      {
        _id: batch._id,
        tenantId,
        isDeleted: false,
        processingFailedAt: null,
        "batchExceptions._id": { $all: exceptionIds },
        $and: [
          PENDING_BATCH,
          {
            $or: [
              { fileImportStatus: { $ne: "importing" } },
              { fileImportStartedAt: { $lt: new Date(Date.now() - BATCH_IMPORT_STALE_MS) } },
            ],
          },
        ],
      },
      {
        $push: { batchPayments: { $each: entries } },
        $pull: { batchExceptions: { _id: { $in: exceptionIds } } },
      },
    );
    if (moved.modifiedCount !== 1) {
      if (await isStamped(batch._id)) return maintenanceRefusal(res);
      const now = await BatchDetail.findOne({ _id: batch._id, tenantId, isDeleted: false }).lean();
      if (!now) {
        return res.status(404).json({ success: false, message: "Batch not found. Please check the batch ID." });
      }
      if (isFailedProcessing(now)) return res.status(409).json(failedProcessingRefusal(now));
      if (!isPendingBatchStatus(now.batchStatus)) return res.status(409).json(exceptionBatchNotPending(now));
      if (now.fileImportStatus === "importing") {
        return res.status(503).json({
          success: false,
          code: "BATCH_IMPORT_IN_PROGRESS",
          message: "This batch's file is being imported. Nothing was changed; try again shortly.",
        });
      }
      return res.status(409).json({
        success: false,
        code: "BATCH_EXCEPTION_CHANGED",
        message: "This exception was changed by another request (it may already be resolved). Nothing was changed; refresh the batch.",
      });
    }

    const updated = await loadBatchDetailEnriched(batch._id, req, tenantId);

    const createdByName = await resolveCreatedByName(
      updated.createdBy,
      tenantId
    );

    const count = matchingExceptions.length;
    const data = enrichBatchWithDownloadUrl({
      ...updated,
      createdBy: createdByName,
    });
    return res.status(200).json({
      message:
        count === 1
          ? "Batch exception resolved; 1 row moved to batch payment"
          : `Batch exception resolved; ${count} rows moved to batch payment`,
      data,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] resolveBatchException");
    return res.status(500).json({
      success: false,
      message: "Failed to resolve batch exception",
    });
  }
}

/**
 * Move selected batch payment rows into batch exceptions (e.g. manual exclude from payment file).
 * POST /api/batch-details/exclude-payments/:batchDetailId
 * Body: { paymentEntryIds: string[] } — Mongo _id of each batchPayments subdocument
 */
export async function excludeBatchPaymentsToExceptions(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can exclude batch payment rows",
      });
    }

    const { batchDetailId } = req.params;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const raw = req.body?.paymentEntryIds;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({
        success: false,
        message: "paymentEntryIds must be a non-empty array of batch payment subdocument _id values",
      });
    }
    const uniqueIds = [...new Set(raw.map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No valid payment entry ids provided",
      });
    }

    const batch = await BatchDetail.findOne({
      _id: batchDetailId,
      tenantId,
      isDeleted: false,
    });
    if (!batch) {
      return res.status(404).json({
        success: false,
        message: "Batch not found. Please check the batch ID.",
      });
    }

    // a failed batch's payments are what finance reconciles against: never changed (P0 containment)
    if (isFailedProcessing(batch)) {
      return res.status(409).json(failedProcessingRefusal(batch));
    }
    const st = String(batch.batchStatus || "").trim().toLowerCase();
    if (st !== "pending") {
      return res.status(400).json(excludeNotPending(batch));
    }

    const payments = Array.isArray(batch.batchPayments) ? batch.batchPayments : [];
    const idWanted = new Set(uniqueIds);
    const toMove = payments.filter(
      (p) => p._id && idWanted.has(String(p._id)),
    );
    if (toMove.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "No matching batch payment rows for the given ids. Select rows on Batch Payments and try again.",
      });
    }
    if (toMove.length !== uniqueIds.length) {
      return res.status(400).json({
        success: false,
        message: `Only ${toMove.length} of ${uniqueIds.length} id(s) matched rows in this batch. None were moved.`,
        matched: toMove.length,
        requested: uniqueIds.length,
      });
    }

    const exceptionsToAdd = [];
    for (const p of toMove) {
      const ex = batchPaymentProcess.batchPaymentEntryToException(p);
      if (ex) exceptionsToAdd.push(ex);
    }
    // One conditional update (P0, owner 2026-12-29): the rows move only if the batch is STILL pending
    // ("pending", any case, as checked above), not marked failed, not being imported, and still holds
    // every selected payment (two concurrent excludes move them once). Never a read-modify-save.
    const moveIds = toMove.map((p) => p._id);
    const moved = await BatchDetail.updateOne(
      {
        _id: batch._id,
        tenantId,
        isDeleted: false,
        processingFailedAt: null,
        batchStatus: { $regex: /^\s*pending\s*$/i },
        "batchPayments._id": { $all: moveIds },
        $or: [
          { fileImportStatus: { $ne: "importing" } },
          { fileImportStartedAt: { $lt: new Date(Date.now() - BATCH_IMPORT_STALE_MS) } },
        ],
      },
      {
        $pull: { batchPayments: { _id: { $in: moveIds } } },
        $push: { batchExceptions: { $each: exceptionsToAdd } },
      },
    );
    if (moved.modifiedCount !== 1) {
      const now = await BatchDetail.findOne({ _id: batch._id, tenantId, isDeleted: false }).lean();
      if (!now) {
        return res.status(404).json({ success: false, message: "Batch not found. Please check the batch ID." });
      }
      // batch maintenance holds the batch (the fence in the update's filter refused it): nothing changed
      if (now.maintenanceLockId) return maintenanceRefusal(res);
      if (isFailedProcessing(now)) return res.status(409).json(failedProcessingRefusal(now));
      if (String(now.batchStatus || "").trim().toLowerCase() !== "pending") {
        return res.status(400).json(excludeNotPending(now));
      }
      if (now.fileImportStatus === "importing") {
        return res.status(503).json({
          success: false,
          code: "BATCH_IMPORT_IN_PROGRESS",
          message: "This batch's file is being imported. Nothing was changed; try again shortly.",
        });
      }
      return res.status(409).json({
        success: false,
        code: "BATCH_PAYMENTS_CHANGED",
        message: "These payment rows were changed by another request (they may already be excluded). Nothing was changed; refresh the batch.",
      });
    }

    const updated = await loadBatchDetailEnriched(batch._id, req, tenantId);
    const createdByName = await resolveCreatedByName(
      updated.createdBy,
      tenantId,
    );
    const withStatus = await enrichBatchDetailWithMembershipStatus(
      updated,
      req,
    );
    const data = enrichBatchWithDownloadUrl({
      ...withStatus,
      createdBy: createdByName,
    });
    const n = toMove.length;
    return res.status(200).json({
      message:
        n === 1
          ? "1 member moved to exceptions"
          : `${n} members moved to exceptions`,
      data,
    });
  } catch (error) {
    logger.error(
      { err: error.message },
      "[BatchDetail] excludeBatchPaymentsToExceptions",
    );
    return res.status(500).json({
      success: false,
      message: "Failed to exclude batch payment rows",
    });
  }
}

/**
 * Largest Manual Payment Entry (owner, 2026-12-28): EUR 1,000.00. The highest annual fee is
 * EUR 326 and a member a full year unpaid can be cancelled, so a larger entry is an input error.
 * Applies to the entry's combined total (the CRM sums Arrears + Current + Advance before sending),
 * and keeps any batch (up to 5,000 entries) far inside the safe integer range.
 */
export const MAX_MANUAL_PAYMENT_CENTS = 100000;

// how many times add-profile re-tries its conditional push when the batch changed under it (see there)
const ADD_PROFILE_PUSH_ATTEMPTS = 3;

const ADD_PROFILE_SCOPE = "batch.add-profile";
// Manual Payment Entry adds only to a batch that is still pending (P1, owner 2026-12-28): a queued,
// processing or processed batch is never changed. Case-insensitive; a batch stored without a status
// is pending (the schema default).
const PENDING_BATCH = {
  $or: [{ batchStatus: { $regex: /^\s*pending\s*$/i } }, { batchStatus: { $exists: false } }, { batchStatus: null }],
};
// A key claimed for a payment that was never added (the request stopped between the claim and the
// conditional push) is RELEASED - retired for good, never reused - once untouched for this long, so
// the CRM, which keeps a key until its outcome is known, learns that it was not applied (P0 key
// retention, 2026-12-28). Release and completion are compare-and-set on the record (status +
// claimId): if the original request was only slow and adds its payment after the release, its
// completion fails and it takes the payment back out (see addPaymentToBatch).
export const ADD_PROFILE_KEY_RELEASE_MS = 2 * 60 * 1000;

/**
 * Possible duplicates (Option C, owner 2026-12-29): a NEW submission that looks identical to one
 * already recorded is answered 409 POSSIBLE_DUPLICATE with what was recorded; nothing is created and
 * the key is not used. Submitting again with `confirmPossibleDuplicate: true` creates it: a warning,
 * never a refusal. A retry with a known key is answered by the key first (replay / 409), never warned.
 * Manual Payment Entry: another Manual Payment entry of the same batch for the same member and amount.
 * Create Batch Payment: a batch of the tenant, not deleted, with the same type, reference number
 * (trimmed, case-insensitive), batch date and payment date.
 */
const confirmsPossibleDuplicate = (body) =>
  body?.confirmPossibleDuplicate === true || body?.confirmPossibleDuplicate === "true";
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What an add-profile key was first used for, and whether that payment was added. */
async function addProfileKeyOutcome(prior, tenantId, key) {
  const fp = prior?.fingerprint || {};
  const released = prior?.status === "released";
  const entry =
    !released && fp.batchDetailId && mongoose.isValidObjectId(fp.batchDetailId)
      ? await BatchDetail.exists({ _id: fp.batchDetailId, tenantId, "batchPayments.idempotencyKey": key })
      : null;
  return {
    applied: !released && (prior?.status === "completed" || Boolean(entry)),
    released,
    batchDetailId: fp.batchDetailId ?? null,
    membershipNumber: fp.membershipNumber ?? null,
    amountCents: fp.amountCents ?? null,
  };
}

function keyReusedResponse(res, keyOutcome) {
  return res.status(409).json({
    success: false,
    code: "IDEMPOTENCY_KEY_REUSED",
    keyOutcome,
    message: keyOutcome.applied
      ? "This idempotency key was already used: that earlier payment entry was added. Nothing new was added."
      : keyOutcome.released
        ? "The earlier payment entry with this idempotency key was not added, and the key is retired. Nothing was added; submit again to add this payment."
        : "This idempotency key belongs to an earlier payment entry that has not completed yet. Nothing was added; try again in a few minutes.",
  });
}
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/** null when `body.idempotencyKey` is usable, else `{ code, message }` for a 400. */
export function checkIdempotencyKey(body) {
  const key = body.idempotencyKey;
  if (typeof key !== "string" || !IDEMPOTENCY_KEY_RE.test(key)) {
    return {
      code: "IDEMPOTENCY_KEY_REQUIRED",
      message:
        "idempotencyKey is required: 8-128 letters, digits or . _ : - , one per payment entry, reused only to retry that same entry.",
    };
  }
  return null;
}

/** null when `body.amountCents` meets the contract, else `{ code, message }` for a 400. */
export function checkAmountCents(body) {
  if (Object.prototype.hasOwnProperty.call(body, "amount")) {
    return {
      code: "AMOUNT_UNIT_AMBIGUOUS",
      message:
        "The amount field is no longer accepted because its unit is ambiguous. Send amountCents: the amount in whole cents (EUR 15.15 = 1515).",
    };
  }
  const cents = body.amountCents;
  if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents <= 0) {
    return {
      code: "INVALID_AMOUNT_CENTS",
      message:
        "amountCents is required and must be a whole number of cents greater than zero (EUR 15.15 = 1515).",
    };
  }
  if (cents > MAX_MANUAL_PAYMENT_CENTS) {
    return {
      code: "AMOUNT_ABOVE_LIMIT",
      message: "A manual payment entry cannot exceed EUR 1,000.00 (amountCents 100000).",
    };
  }
  return null;
}

export async function addPaymentToBatch(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can add payments to batch details",
      });
    }

    const { batchDetailId } = req.params;
    const body = req.body || {};
    const { membershipNumber, memberName, badgeReferenceNumber } = body;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);

    const membershipNumberTrimmed =
      membershipNumber != null ? String(membershipNumber).trim() : "";
    const memberNameTrimmed =
      memberName != null ? String(memberName).trim() : "";
    const badgeRefTrimmed =
      badgeReferenceNumber != null
        ? String(badgeReferenceNumber).trim()
        : "";
    // Monetary-unit contract (P0 fix, 2026-12-28): the amount is `amountCents`, a JSON number that
    // is a positive whole number of cents (EUR 15.15 -> 1515). The old `amount` field is refused,
    // never converted: the CRM sent cents in it while this handler read euros, so guessing its unit
    // posted 100 times the amount. A file import's euros are converted in the import itself.
    const amountCheck = checkAmountCents(body);
    if (amountCheck) {
      return res.status(400).json({ success: false, ...amountCheck });
    }
    const amountInCents = body.amountCents;
    // Duplicate-submission protection (P0 fix, 2026-12-28): every entry carries an idempotency key.
    // The key is claimed per tenant (idempotencyRecords, unique index) and stored on the entry; the
    // entry is pushed only when no entry of the batch has the same key (one atomic update), so a
    // double click, a retry or a concurrent duplicate adds at most one payment. A new key is a new
    // payment, even with identical details.
    const keyCheck = checkIdempotencyKey(body);
    if (keyCheck) {
      return res.status(400).json({ success: false, ...keyCheck });
    }
    const idempotencyKey = body.idempotencyKey;

    if (!membershipNumberTrimmed) {
      return res.status(400).json({
        success: false,
        message: "membershipNumber is required",
      });
    }
    if (!memberNameTrimmed) {
      return res
        .status(400)
        .json({ success: false, message: "memberName is required" });
    }
    if (!badgeRefTrimmed) {
      return res.status(400).json({
        success: false,
        message: "badgeReferenceNumber is required",
      });
    }
    const batch = await BatchDetail.findOne({
      _id: batchDetailId,
      tenantId,
      isDeleted: false,
    });
    if (!batch) {
      return res.status(404).json({
        success: false,
        message: "Batch detail not found. Please check the batch ID.",
      });
    }

    const batchRefTrimmed = String(batch.referenceNumber || "").trim();
    if (batchRefTrimmed !== badgeRefTrimmed) {
      return res.status(400).json({
        success: false,
        message:
          "Badge reference number does not match this batch. The membership number, badge reference number, and batch ID must belong to the same batch.",
      });
    }

    const { profile, lookupError } = await findProfileByMembershipNumber(
      req,
      membershipNumberTrimmed,
    );
    if (!profile) {
      return res.status(404).json({
        success: false,
        message: lookupError,
      });
    }

    // Fail closed: nothing is claimed or written until the unique key index is confirmed.
    const storeReady = isIdempotencyStoreReady() || (await ensureIdempotencyIndexes().catch(() => false));
    if (!storeReady) {
      return res.status(503).json({
        success: false,
        code: "IDEMPOTENCY_STORE_UNAVAILABLE",
        message: "Payments cannot be added right now (duplicate protection is not ready). Nothing was saved; try again shortly.",
      });
    }
    const fingerprint = {
      batchDetailId: String(batch._id),
      membershipNumber: membershipNumberTrimmed,
      amountCents: amountInCents,
    };
    if (!confirmsPossibleDuplicate(body)) {
      const keyKnown = await IdempotencyRecord.exists({ tenantId, scope: ADD_PROFILE_SCOPE, key: idempotencyKey });
      const similar = keyKnown
        ? null
        : (batch.batchPayments || []).filter(
            (p) =>
              p?.idempotencyKey &&
              p.idempotencyKey !== idempotencyKey &&
              String(p.membershipNumber || "").trim() === membershipNumberTrimmed &&
              p.fileRow?.valueForPeriodSelected === amountInCents,
          );
      if (similar?.length) {
        const latest = similar.reduce((a, b) => ((b.addedAt ?? 0) > (a.addedAt ?? 0) ? b : a));
        const me = String(req.user?.userId || req.user?.id || req.user?.sub || "");
        return res.status(409).json({
          success: false,
          code: "POSSIBLE_DUPLICATE",
          possibleDuplicate: {
            kind: "manualPayment",
            count: similar.length,
            membershipNumber: membershipNumberTrimmed,
            amountCents: amountInCents,
            addedAt: latest.addedAt ?? null,
            addedBy: latest.addedBy ? await resolveCreatedByName(latest.addedBy, tenantId) : null,
            addedByMe: Boolean(me && latest.addedBy === me),
          },
          message: "A payment for this member with the same amount is already in this batch. Nothing was added; confirm to add another.",
        });
      }
    }
    let claimId = uuidv4();
    try {
      await IdempotencyRecord.create({
        tenantId,
        scope: ADD_PROFILE_SCOPE,
        key: idempotencyKey,
        fingerprint,
        claimId,
        createdBy: req.user?.id || req.userId || null,
      });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      const prior = await IdempotencyRecord.findOne({ tenantId, scope: ADD_PROFILE_SCOPE, key: idempotencyKey }).lean();
      const same =
        prior &&
        prior.fingerprint?.batchDetailId === fingerprint.batchDetailId &&
        prior.fingerprint?.membershipNumber === fingerprint.membershipNumber &&
        prior.fingerprint?.amountCents === fingerprint.amountCents;
      if (!prior || prior.status === "released") {
        // a retired key is never used again, with any details
        return keyReusedResponse(res, await addProfileKeyOutcome(prior, tenantId, idempotencyKey));
      }
      if (same) {
        // a retry of the same entry continues the same claim
        claimId = prior.claimId ?? null;
      } else {
        let keyOutcome = await addProfileKeyOutcome(prior, tenantId, idempotencyKey);
        const stale =
          !keyOutcome.applied &&
          prior.status === "pending" &&
          new Date(prior.updatedAt).getTime() < Date.now() - ADD_PROFILE_KEY_RELEASE_MS;
        if (stale) {
          // compare-and-set: of several requests releasing the key, one moves it; the rest re-read
          await IdempotencyRecord.updateOne(
            { _id: prior._id, status: "pending", claimId: prior.claimId ?? null },
            { $set: { status: "released" } },
          );
          keyOutcome = await addProfileKeyOutcome(
            await IdempotencyRecord.findOne({ _id: prior._id, tenantId }).lean(),
            tenantId,
            idempotencyKey,
          );
        }
        return keyReusedResponse(res, keyOutcome);
      }
    }

    const fileRow = {
      membershipNumber: membershipNumberTrimmed,
      lastName: null,
      firstName: null,
      fullName: memberNameTrimmed,
      valueForPeriodSelected: amountInCents,
      rowIndex: 0,
    };

    const paymentEntry =
      batchPaymentProcess.buildBatchPaymentEntryFromProfile(profile, fileRow);
    paymentEntry.idempotencyKey = idempotencyKey;
    paymentEntry.addedAt = new Date();
    paymentEntry.addedBy = String(req.user?.userId || req.user?.id || req.user?.sub || "") || undefined;
    // never while the batch's file is being imported: the import replaces the batch's rows as a
    // whole and would drop this payment (an import stopped by a restart no longer blocks it)
    // The push is conditional; when it does not apply, the reason is read ONCE (one snapshot) and acted
    // on. If that snapshot shows the push would now apply (an import that blocked it has just finished:
    // the only change from blocked to allowed), the same conditional push is tried again, at most
    // ADD_PROFILE_PUSH_ATTEMPTS times. Before this, the reason was checked with separate reads, and an
    // import completing between them made every check miss: 404 "not found" for an existing batch.
    let replayed = false;
    for (let attempt = 1; ; attempt += 1) {
      const pushed = await BatchDetail.updateOne(
        {
          _id: batch._id,
          tenantId,
          isDeleted: false,
          "batchPayments.idempotencyKey": { $ne: idempotencyKey },
          $and: [
            PENDING_BATCH,
            {
              $or: [
                { fileImportStatus: { $ne: "importing" } },
                { fileImportStartedAt: { $lt: new Date(Date.now() - BATCH_IMPORT_STALE_MS) } },
              ],
            },
          ],
        },
        { $push: { batchPayments: paymentEntry } },
      );
      if (pushed.modifiedCount === 1) break;
      const now = await BatchDetail.findOne({ _id: batch._id, tenantId })
        .select("isDeleted batchStatus fileImportStatus fileImportStartedAt maintenanceLockId batchPayments.idempotencyKey")
        .lean();
      if (now && !now.isDeleted && (now.batchPayments || []).some((p) => p?.idempotencyKey === idempotencyKey)) {
        replayed = true;
        break;
      }
      // batch maintenance holds the batch (the fence refused the push): nothing added, the key's claim is kept
      // so the same request completes after the maintenance
      if (now?.maintenanceLockId) return maintenanceRefusal(res);
      if (!now || now.isDeleted) {
        return res.status(404).json({
          success: false,
          message: "Batch detail not found. Please check the batch ID.",
        });
      }
      if (!isPendingBatchStatus(now.batchStatus)) {
        // the batch has moved on (queued / processing / processed): this payment can never be added,
        // so this request's own claim is retired and the answer is definitive
        await IdempotencyRecord.updateOne(
          { tenantId, scope: ADD_PROFILE_SCOPE, key: idempotencyKey, claimId: claimId ?? null, status: "pending" },
          { $set: { status: "released" } },
        );
        return res.status(409).json({
          success: false,
          code: "BATCH_NOT_PENDING",
          keyOutcome: await addProfileKeyOutcome(
            await IdempotencyRecord.findOne({ tenantId, scope: ADD_PROFILE_SCOPE, key: idempotencyKey }).lean(),
            tenantId,
            idempotencyKey,
          ),
          message: "This batch is no longer pending (it has been queued or processed), so payments cannot be added to it. Nothing was added.",
        });
      }
      const importRunning =
        now.fileImportStatus === "importing" &&
        !(now.fileImportStartedAt && new Date(now.fileImportStartedAt).getTime() < Date.now() - BATCH_IMPORT_STALE_MS);
      if (importRunning || attempt >= ADD_PROFILE_PUSH_ATTEMPTS) {
        return res.status(503).json({
          success: false,
          code: "BATCH_IMPORT_IN_PROGRESS",
          message: "This batch's file is still being imported. The payment was not added; try again shortly.",
        });
      }
      // the snapshot says the push would now apply: try it again
    }
    // the payment is final only once this claim completes (compare-and-set on its claimId). If the
    // key was released meanwhile (this request stalled past ADD_PROFILE_KEY_RELEASE_MS), the
    // payment is taken back out: a released key never has a payment.
    const completed = await IdempotencyRecord.updateOne(
      {
        tenantId,
        scope: ADD_PROFILE_SCOPE,
        key: idempotencyKey,
        claimId: claimId ?? null,
        status: { $in: ["pending", "completed"] },
      },
      { $set: { status: "completed" } },
    );
    if (completed.matchedCount !== 1) {
      await BatchDetail.updateOne(
        { _id: batch._id, tenantId },
        { $pull: { batchPayments: { idempotencyKey } } },
      );
      logger.warn({ batchDetailId: String(batch._id) }, "[BatchDetail] add-profile: key released while the request stalled; payment taken back out");
      return keyReusedResponse(
        res,
        await addProfileKeyOutcome(
          await IdempotencyRecord.findOne({ tenantId, scope: ADD_PROFILE_SCOPE, key: idempotencyKey }).lean(),
          tenantId,
          idempotencyKey,
        ),
      );
    }

    const updated = await loadBatchDetailEnriched(batch._id, req, tenantId);

    const createdByName = await resolveCreatedByName(
      updated.createdBy,
      tenantId
    );

    const data = enrichBatchWithDownloadUrl({
      ...updated,
      createdBy: createdByName,
    });
    return res.status(200).json({
      message: replayed
        ? "Payment was already added to batch (same idempotency key); not added again."
        : "Payment added to batch successfully.",
      replayed,
      data,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] addPaymentToBatch");
    return res.status(500).json({
      success: false,
      message: "Failed to add payment to batch",
    });
  }
}

/** A batch whose processing failed (status "failed" in any case, or the permanent marker). */
/** The same rule as PENDING_BATCH, for a batch already read: case-insensitive "pending", or no status. */
export function isPendingBatchStatus(status) {
  return status == null || /^\s*pending\s*$/i.test(String(status));
}

function excludeNotPending(batch) {
  return {
    success: false,
    code: "BATCH_NOT_PENDING",
    message: "Batch can only be edited while status is pending",
    batchStatus: batch.batchStatus,
  };
}

function exceptionBatchNotPending(batch) {
  return {
    success: false,
    code: "BATCH_NOT_PENDING",
    batchStatus: batch.batchStatus,
    message: "This batch is no longer pending (it has been queued or processed), so its exceptions cannot be resolved. Nothing was changed.",
  };
}

export function isFailedProcessing(batch) {
  return (
    batch?.processingFailedAt != null ||
    String(batch?.batchStatus ?? "").trim().toLowerCase() === "failed"
  );
}

function failedProcessingRefusal(batch) {
  return {
    success: false,
    code: "BATCH_PROCESSING_FAILED",
    batchStatus: batch.batchStatus,
    processedTransactions: batch.processedTransactions ?? null,
    totalTransactions: batch.totalTransactions ?? null,
    message:
      "Processing of this batch failed part-way, so some of its payments may already be posted to the ledger. It cannot be processed again. Ask finance to review the batch's ledger entries before any further action.",
  };
}

export function isValidationFailed(batch) {
  return String(batch?.batchStatus ?? "").trim().toLowerCase() === BATCH_VALIDATION_FAILED;
}

function validationFailedRefusal(batch) {
  return {
    success: false,
    code: "BATCH_VALIDATION_FAILED",
    batchStatus: batch.batchStatus,
    validationFailureCode: batch.validationFailureCode ?? null,
    reason: batch.processingFailureReason ?? null,
    message:
      "This batch failed validation before any payment was posted, so nothing reached the ledger. It cannot be processed as it is: finance can reset it to pending to correct or delete it.",
  };
}

/**
 * POST /batch-details/reset-validation/:batchDetailId  { reason }
 * Finance resets a validation-failed batch to pending, only once nothing posted is positively
 * established (batch.validation.service.js). Fail closed: the ledger gate must be ready and every
 * check must be read; a read failure changes nothing (503), a contradiction freezes the batch for
 * reconciliation (409 BATCH_INTEGRITY_FAILURE). One compare-and-set on the state the checks read.
 */
export async function resetBatchValidation(req, res) {
  try {
    const { batchDetailId } = req.params;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    if (!mongoose.Types.ObjectId.isValid(String(batchDetailId))) {
      return res.status(404).json({ success: false, message: "Batch detail not found" });
    }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (reason.length < 3 || reason.length > 500) {
      return res.status(400).json({ success: false, code: "RESET_REASON_REQUIRED", message: "A reason (3-500 characters) is required to reset a batch." });
    }
    if (!(await ensureLedgerIntegrity())) {
      return res.status(503).json({ success: false, code: "LEDGER_INTEGRITY_UNCONFIRMED", message: "The ledger's integrity checks are not confirmed yet, so whether anything was posted cannot be established. Nothing was changed; try again later." });
    }
    const batch = await BatchDetail.findOne({ _id: batchDetailId, tenantId, isDeleted: false })
      .select("_id tenantId referenceNumber batchStatus validationFailedAt validationFailureCode processingFailureReason processingFailedAt postingStartedAt postingRefs")
      .read("primary")
      .lean();
    if (!batch) return res.status(404).json({ success: false, message: "Batch detail not found" });
    if (isFailedProcessing(batch)) return res.status(409).json(failedProcessingRefusal(batch));
    if (!isValidationFailed(batch)) {
      return res.status(409).json({ success: false, code: "BATCH_NOT_VALIDATION_FAILED", batchStatus: batch.batchStatus, message: "Only a batch that failed validation before posting can be reset. Nothing was changed." });
    }

    let traces;
    try {
      traces = await findPostedTraces(tenantId, batch);
    } catch (err) {
      logger.error({ batchDetailId, error: err?.message }, "[resetBatchValidation] posted-trace check failed; nothing changed");
      return res.status(503).json({ success: false, code: "BATCH_RESET_UNCERTAIN", message: "Whether anything of this batch was posted could not be established. Nothing was changed; try again later." });
    }
    if (traces.length) {
      const now = new Date();
      const frozen = await BatchDetail.updateOne(
        { _id: batch._id, tenantId, isDeleted: false, batchStatus: batch.batchStatus, processingFailedAt: null },
        {
          $set: {
            batchStatus: "failed",
            processingFailedAt: now,
            requiresReconciliation: true,
            processingFailureReason: `BATCH_INTEGRITY_FAILURE: validation-failed batch shows posted traces (${traces.join(", ")})`,
          },
        }
      );
      logger.error({ alert: "BATCH_INTEGRITY_FAILURE", batchDetailId, tenantId, traces, frozen: frozen.matchedCount === 1 }, "[resetBatchValidation] posted traces on a validation-failed batch; frozen for reconciliation");
      return res.status(409).json({ success: false, code: "BATCH_INTEGRITY_FAILURE", findings: traces, message: "This batch shows ledger activity although it failed validation before posting. It is frozen for finance reconciliation and was not reset." });
    }

    const userId = req.user?.userId || req.user?.id || req.user?.sub || null;
    const now = new Date();
    const reset = await BatchDetail.updateOne(
      {
        _id: batch._id,
        tenantId,
        isDeleted: false,
        batchStatus: batch.batchStatus,
        validationFailedAt: batch.validationFailedAt ?? null,
        postingStartedAt: null,
        processingFailedAt: null,
        "postingRefs.0": { $exists: false },
      },
      {
        $set: {
          batchStatus: "pending",
          postingProtocol: null,
          validationFailedAt: null,
          validationFailureCode: null,
          processingFailureReason: null,
          processingClaimId: null,
          processingStartedAt: null,
          processingCompletedAt: null,
          queuedAt: null,
          totalTransactions: 0,
          processedTransactions: 0,
          failedTransactions: 0,
        },
        $push: {
          validationResets: {
            at: now,
            by: userId,
            reason,
            code: batch.validationFailureCode ?? null,
            failureReason: batch.processingFailureReason ?? null,
            failedAt: batch.validationFailedAt ?? null,
          },
        },
      }
    );
    if (reset.matchedCount !== 1) {
      if (await isStamped(batchDetailId)) return maintenanceRefusal(res);
      return res.status(409).json({ success: false, code: "BATCH_CHANGED", message: "The batch changed while it was being checked. Nothing was changed; reload it." });
    }
    logger.info({ batchDetailId, tenantId, by: userId, code: batch.validationFailureCode }, "[resetBatchValidation] validation-failed batch reset to pending");
    return res.status(200).json({ success: true, data: { batchDetailId: String(batch._id), batchStatus: "pending" }, message: "Batch reset to pending. Nothing of it had been posted." });
  } catch (error) {
    logger.error({ error: error?.message }, "[resetBatchValidation] failed");
    return res.status(500).json({ success: false, message: "Failed to reset the batch" });
  }
}

export async function processBatchDetail(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can process batch details",
      });
    }

    const { batchDetailId } = req.params;
    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const batch = await BatchDetail.findOne({
      _id: batchDetailId,
      tenantId,
      isDeleted: false,
    }).lean();
    if (!batch) {
      return res
        .status(404)
        .json({ success: false, message: "Batch detail not found" });
    }

    if (batch.batchStatus === "processed") {
      return res.status(400).json({
        success: false,
        message: "Batch is already processed",
        batchStatus: batch.batchStatus,
      });
    }
    if (
      batch.batchStatus === "queued" ||
      batch.batchStatus === "processing" ||
      batch.batchStatus === "processing_in_progress"
    ) {
      return res.status(400).json({
        success: false,
        message: "Batch is already queued/being processed",
        batchStatus: batch.batchStatus,
      });
    }

    // P0 containment (owner, 2026-12-29): a batch whose processing failed may already have some of its
    // payments in the ledger. Batch postings carry no per-payment key (random docNo) and no batch id,
    // and the progress count is written only after each chunk, so whether a payment posted cannot be
    // established reliably: such a batch is never processed again. Existing records are left as they
    // are (nothing reversed, deleted or corrected); finance reviews the batch's ledger entries.
    if (isFailedProcessing(batch)) {
      return res.status(409).json(failedProcessingRefusal(batch));
    }
    if (isValidationFailed(batch)) {
      return res.status(409).json(validationFailedRefusal(batch));
    }
    // only a pending batch is queued (fail closed: a status this code does not know is never queued)
    if (!isPendingBatchStatus(batch.batchStatus)) {
      return res.status(409).json({
        success: false,
        code: "BATCH_NOT_PENDING",
        batchStatus: batch.batchStatus,
        message: "Only a pending batch can be processed. Nothing was changed.",
      });
    }

    const batchPayments = Array.isArray(batch.batchPayments)
      ? batch.batchPayments
      : [];
    if (batchPayments.length === 0) {
      return res.status(400).json({
        success: false,
        message:
          "Batch has no batchPayments to process (only batchPayments are processed, not exceptions)",
      });
    }

    // a batch whose file import is running, failed or was interrupted is never processed: its
    // imported rows are missing or incomplete (P0, owner 2026-12-28)
    const INCOMPLETE_IMPORT = ["importing", "failed"];
    if (INCOMPLETE_IMPORT.includes(batch.fileImportStatus)) {
      return res.status(409).json({
        success: false,
        code: "BATCH_IMPORT_INCOMPLETE",
        fileImportStatus: batch.fileImportStatus,
        message: "This batch's file import did not complete, so it cannot be processed. Submit the batch creation again to finish the import, or delete the batch and create it again.",
      });
    }

    const userId = req.user?.userId || req.user?.id || req.user?.sub || null;

    // Queued at most once (P0, 2026-12-29): batch posting has no per-payment duplicate guard, so a
    // second job on the same batch would post every payment again. The update is a compare-and-set on
    // the status this request read: of concurrent requests only one queues, and a request whose read
    // was overtaken (the batch was queued, claimed by the job or processed since) queues nothing.
    // a guarded entry (batch maintenance): queued only if no maintenance has begun by the time it commits.
    // queueRequestId identifies this request's write, so an uncertain commit is reconciled by it.
    const queueRequestId = crypto.randomUUID();
    let queued;
    try {
      queued = await withBatchEntryGuard((session) => BatchDetail.updateOne(
      {
        _id: batchDetailId,
        tenantId,
        isDeleted: false,
        fileImportStatus: { $nin: INCOMPLETE_IMPORT },
        batchStatus: batch.batchStatus ?? null,
        processingFailedAt: null,
      },
      {
        $set: {
          batchStatus: "queued",
          queueRequestId,
          queuedBy: userId,
          queuedAt: new Date(),
          processingStartedAt: null,
          processingCompletedAt: null,
          totalTransactions: batchPayments.length,
          processedTransactions: 0,
          failedTransactions: 0,
        },
      },
      { session }
      ));
    } catch (err) {
      if (err instanceof BatchMaintenanceError) return maintenanceRefusal(res);
      if (!isUncertainCommit(err)) throw err;
      const landed = await BatchDetail.exists({ _id: batchDetailId, tenantId, queueRequestId }).read("primary");
      if (!landed) {
        return res.status(503).json({
          success: false,
          code: OUTCOME_UNCERTAIN_CODE,
          message: "The batch could not be confirmed as queued. Check its status before submitting again: it is queued at most once.",
        });
      }
      queued = { matchedCount: 1, reconciled: true };
    }
    if (queued.matchedCount !== 1) {
      if (await isStamped(batchDetailId)) return maintenanceRefusal(res);
      const now = await BatchDetail.findOne({ _id: batchDetailId, tenantId, isDeleted: false })
        .select("batchStatus fileImportStatus processingFailedAt processedTransactions failedTransactions totalTransactions")
        .lean();
      if (!now) {
        return res.status(404).json({ success: false, message: "Batch detail not found" });
      }
      if (isFailedProcessing(now)) {
        return res.status(409).json(failedProcessingRefusal(now));
      }
      if (!INCOMPLETE_IMPORT.includes(now.fileImportStatus)) {
        return res.status(400).json({
          success: false,
          code: "BATCH_ALREADY_QUEUED",
          message: "Batch is already queued/being processed",
          batchStatus: now.batchStatus,
        });
      }
      return res.status(409).json({
        success: false,
        code: "BATCH_IMPORT_INCOMPLETE",
        message: "This batch's file import did not complete, so it cannot be processed. Submit the batch creation again to finish the import, or delete the batch and create it again.",
      });
    }

    try {
      await publisher.publish(
        "batch.process.queued.v1",
        {
          batchDetailId,
          tenantId,
          userId: userId || batch.createdBy || null,
          createdBy: batch.createdBy || null,
          batchName: batch.description || "",
          referenceNumber: batch.referenceNumber || "",
          description: batch.description || "",
          totalTransactions: batchPayments.length,
          status: "queued",
        },
        {
          tenantId,
          exchange: "batch.events",
          routingKey: "batch.process.queued.v1",
          metadata: { service: "account-service", version: "1.0" },
        }
      );
    } catch (err) {
      logger.warn(
        { batchDetailId, err: err.message },
        "[BatchDetail] failed to publish queued event"
      );
    }

    return res.status(202).json({
      success: true,
      message: "Batch queued for processing",
      batchId: batchDetailId,
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] processBatchDetail");
    if (error?.code === "BATCH_TRANSACTIONS_UNAVAILABLE") {
      return res.status(503).json({ success: false, code: error.code, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: "Failed to start batch processing",
    });
  }
}

export async function getBatchQueueStats(req, res) {
  try {
    if (req.user?.userType !== "CRM") {
      return res.status(403).json({
        success: false,
        message: "Only CRM users can access batch queue stats",
      });
    }

    const tenantId = trustedTenantId(req);
    if (!tenantId) return rejectMissingTenant(res);
    const query = { tenantId, isDeleted: false };

    const [statusCounts, queueRows, inProgress] = await Promise.all([
      BatchDetail.aggregate([
        { $match: query },
        {
          $group: {
            _id: "$batchStatus",
            count: { $sum: 1 },
          },
        },
      ]),
      BatchDetail.find({ ...query, batchStatus: "queued" })
        .sort({ queuedAt: 1, createdAt: 1 })
        .select(
          "_id referenceNumber type batchStatus queuedAt totalTransactions processedTransactions failedTransactions"
        )
        .lean(),
      BatchDetail.findOne({ ...query, batchStatus: "processing_in_progress" })
        .sort({ processingStartedAt: 1, updatedAt: 1 })
        .select(
          "_id referenceNumber type batchStatus queuedAt processingStartedAt totalTransactions processedTransactions failedTransactions"
        )
        .lean(),
    ]);

    const countsByStatus = Object.fromEntries(
      statusCounts.map((x) => [String(x._id || ""), x.count])
    );

    return res.status(200).json({
      success: true,
      data: {
        queued: countsByStatus.queued || 0,
        processing_in_progress: countsByStatus.processing_in_progress || 0,
        processed: countsByStatus.processed || 0,
        failed: countsByStatus.failed || 0,
        inProgressBatch: inProgress || null,
        queueOrder: queueRows,
      },
    });
  } catch (error) {
    logger.error({ err: error.message }, "[BatchDetail] getBatchQueueStats");
    return res.status(500).json({
      success: false,
      message: "Failed to fetch batch queue stats",
    });
  }
}
