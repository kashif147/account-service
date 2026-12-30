import BatchDetail from "../models/batch.detail.model.js";
import { randomUUID } from "node:crypto";
import { runProcessBatchPayments, BatchClaimLostError } from "../controllers/journal.controller.js";
import logger from "../config/logger.js";
import { ensureLedgerIntegrity } from "./ledgerIntegrityGate.service.js";
import { publisher } from "../rabbitMQ/index.js";

const PROCESS_BATCH_CHUNK_SIZE =
  parseInt(process.env.PROCESS_BATCH_CHUNK_SIZE, 10) || 250;

export async function publishBatchProgressEvent({
  eventType,
  tenantId,
  batchDetailId,
  queuedBy,
  createdBy,
  batchName,
  referenceNumber,
  description,
  payload,
}) {
  try {
    const resolvedTenantId = tenantId || null;
    const targetUserId = queuedBy || createdBy || null;
    await publisher.publish(
      eventType,
      {
        batchDetailId,
        tenantId: resolvedTenantId,
        userId: targetUserId,
        createdBy: createdBy || null,
        batchName: batchName || null,
        referenceNumber: referenceNumber || null,
        description: description || null,
        ...payload,
      },
      {
        tenantId: resolvedTenantId || undefined,
        exchange: "batch.events",
        routingKey: eventType,
        metadata: { service: "account-service", version: "1.0" },
      }
    );
  } catch (err) {
    logger.warn(
      { batchDetailId, eventType, err: err.message },
      "[BatchProcessJob] failed to publish event"
    );
  }
}

/**
 * Background job: process batch detail chunks via in-process journal posting.
 */
export async function runBatchProcessing(
  batchDetailId,
  tenantId = null,
  options = {}
) {
  const alreadyClaimed = options?.alreadyClaimed === true;
  // fail closed (design 2.14): nothing is claimed or posted until the ledger's unique indexes and
  // transactions are confirmed; the batch stays as it is (a queued batch is claimed later by the cron).
  if (!(await ensureLedgerIntegrity())) {
    logger.error({ batchDetailId, alert: "LEDGER_INTEGRITY_UNCONFIRMED" }, "[BatchProcess] ledger integrity not confirmed; batch not processed");
    return {
      success: false,
      processed: 0,
      failed: 0,
      code: "LEDGER_INTEGRITY_UNCONFIRMED",
      message: "Ledger integrity is not confirmed: the batch was not processed",
    };
  }
  // Interrupted-processing containment (P0, owner 2026-12-29): every claim has its own id, and every
  // later write of this run is conditional on it (`owned`), so once the batch has been classified as
  // interrupted (batch.recovery.service.js) this run can neither post on nor overwrite the outcome.
  const newClaimId = randomUUID();
  let batch = alreadyClaimed
    ? await BatchDetail.findOne({
        _id: batchDetailId,
        isDeleted: false,
        batchStatus: "processing_in_progress",
        processingFailedAt: null,
        ...(options?.claimId ? { processingClaimId: options.claimId } : {}),
      }).lean()
    : await BatchDetail.findOneAndUpdate(
        {
          _id: batchDetailId,
          isDeleted: false,
          batchStatus: { $in: ["processing", "queued"] },
          // never a batch whose earlier processing failed after posting began (P0 containment)
          processingFailedAt: null,
        },
        {
          $set: {
            batchStatus: "processing_in_progress",
            processingStartedAt: new Date(),
            processingCompletedAt: null,
            processingClaimId: newClaimId,
            processingProgressAt: new Date(),
            postingStartedAt: null,
          },
        },
        { new: true }
      ).lean();
  // an alreadyClaimed batch without a claim id (claimed by an older cron): take one now, conditionally
  if (batch && !batch.processingClaimId) {
    const took = await BatchDetail.findOneAndUpdate(
      { _id: batchDetailId, isDeleted: false, batchStatus: "processing_in_progress", processingFailedAt: null, processingClaimId: null },
      { $set: { processingClaimId: newClaimId, processingProgressAt: new Date(), postingStartedAt: null } },
      { new: true }
    ).lean();
    batch = took;
  }
  const claimId = batch?.processingClaimId ?? null;
  const owned = {
    _id: batchDetailId,
    isDeleted: false,
    batchStatus: "processing_in_progress",
    processingClaimId: claimId,
  };

  if (!batch) {
    const current = await BatchDetail.findOne({
      _id: batchDetailId,
      isDeleted: false,
    })
      .select("batchStatus")
      .lean();
    if (!current) {
      return { success: false, message: "Batch detail not found" };
    }
    if (current.batchStatus === "processed") {
      return {
        success: true,
        message: "Batch was already processed",
        processed: 0,
        failed: 0,
      };
    }
    return {
      success: false,
      message: `Batch is not ready for processing (status: ${current.batchStatus})`,
      processed: 0,
      failed: 0,
    };
  }
  if (batch.batchStatus === "processed") {
    return {
      success: true,
      message: "Batch was already processed",
      processed: 0,
      failed: 0,
    };
  }

  // Ledger postings use the batch record's own tenant (written under the uploader's trusted
  // tenant). A caller/event tenant that disagrees is refused rather than trusted.
  const ledgerTenantId =
    batch.tenantId != null && String(batch.tenantId).trim() !== ""
      ? String(batch.tenantId).trim()
      : null;
  if (!ledgerTenantId || (tenantId && String(tenantId).trim() !== ledgerTenantId)) {
    return {
      success: false,
      message: ledgerTenantId
        ? "Batch tenant does not match the requested tenant"
        : "Batch has no tenant; refusing to post ledger entries",
      processed: 0,
      failed: 0,
    };
  }

  const batchPayments = Array.isArray(batch.batchPayments)
    ? batch.batchPayments
    : [];
  if (batchPayments.length === 0) {
    await BatchDetail.updateOne(
      owned,
      {
        $set: {
          batchStatus: "failed",
          processingFailureReason: "Batch has no batchPayments to process",
          processingCompletedAt: new Date(),
          totalTransactions: 0,
          processedTransactions: 0,
          failedTransactions: 0,
        },
      }
    );
    await publishBatchProgressEvent({
      eventType: "batch.process.completed.v1",
      tenantId: tenantId || batch.tenantId || null,
      batchDetailId,
      queuedBy: batch.queuedBy,
      createdBy: batch.createdBy,
      batchName: batch.description || "",
      referenceNumber: batch.referenceNumber || "",
      description: batch.description || "",
      payload: {
        status: "failed",
        processedTransactions: 0,
        failedTransactions: 0,
        totalTransactions: 0,
        message: "Batch has no batchPayments to process",
      },
    });
    return { success: false, message: "Batch has no batchPayments to process" };
  }

  const chunkSize = Math.max(1, PROCESS_BATCH_CHUNK_SIZE);
  let postingStartedAt = null;
  const allResults = [];
  const allErrors = [];
  let totalProcessed = 0;
  let totalFailed = 0;
  const totalTransactions = batchPayments.length;

  if (alreadyClaimed) {
    await BatchDetail.updateOne(
      owned,
      {
        $set: {
          processingStartedAt: new Date(),
          processingCompletedAt: null,
        },
      }
    );
  }

  const paymentDate =
    batch.paymentDate instanceof Date
      ? batch.paymentDate
      : new Date(batch.paymentDate);

  try {
    for (let offset = 0; offset < batchPayments.length; offset += chunkSize) {
      const chunk = batchPayments.slice(offset, offset + chunkSize);
      let result;
      try {
        result = await runProcessBatchPayments(
          paymentDate,
          chunk,
          batch.type,
          {
            batchName: batch.description || "",
            referenceNumber: batch.referenceNumber || "",
            tenantId: ledgerTenantId,
            userId: batch.createdBy || batch.queuedBy || undefined,
            batchDetailId: String(batchDetailId),
            // write-ahead (fence + heartbeat + posting reference in one write, conditional on this run's
            // claim): every payment's docNo is on the batch before it is posted
            beforePost: async (ref) => {
              const now = new Date();
              const r = await BatchDetail.updateOne(
                owned,
                {
                  $set: { processingProgressAt: now, ...(postingStartedAt ? {} : { postingStartedAt: now }) },
                  $push: { postingRefs: { ...ref, index: offset + ref.index, claimId, recordedAt: now } },
                }
              );
              if (r.matchedCount !== 1) return false;
              postingStartedAt = postingStartedAt || now;
              return true;
            },
          }
        );
      } catch (err) {
        const errMsg = err.message || String(err);
        if (err instanceof BatchClaimLostError) {
          // classified as interrupted while this run was posting: the classification stands
          logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost; posting stopped");
          return { success: false, interrupted: true, message: errMsg, processed: totalProcessed, failed: totalFailed };
        }
        logger.error(
          { batchDetailId, err: errMsg },
          "[BatchProcessJob] runProcessBatchPayments failed"
        );
        await BatchDetail.updateOne(
          owned,
          {
            $set: {
              batchStatus: "failed",
              processingFailedAt: new Date(),
              processingFailureReason: errMsg,
              requiresReconciliation: true,
            },
          }
        );
        return {
          success: false,
          message: errMsg,
          processed: totalProcessed,
          failed: totalFailed,
          errors: allErrors.length ? allErrors : undefined,
        };
      }

      totalProcessed += result.processed ?? 0;
      totalFailed += result.failed ?? 0;
      if (Array.isArray(result.results)) allResults.push(...result.results);
      if (Array.isArray(result.errors)) allErrors.push(...result.errors);

      await BatchDetail.updateOne(
        owned,
        {
          $set: {
            totalTransactions,
            processedTransactions: totalProcessed,
            failedTransactions: totalFailed,
          },
        }
      );

      await publishBatchProgressEvent({
        eventType: "batch.process.progress.v1",
        tenantId: tenantId || batch.tenantId || null,
        batchDetailId,
        queuedBy: batch.queuedBy,
        createdBy: batch.createdBy,
        batchName: batch.description || "",
        referenceNumber: batch.referenceNumber || "",
        description: batch.description || "",
        payload: {
          status: "processing_in_progress",
          processedTransactions: totalProcessed,
          failedTransactions: totalFailed,
          totalTransactions,
        },
      });
    }

    const completed = await BatchDetail.updateOne(
      owned,
      {
        $set: {
          batchStatus: "processed",
          processingCompletedAt: new Date(),
          totalTransactions,
          processedTransactions: totalProcessed,
          failedTransactions: totalFailed,
        },
      }
    );
    if (completed.matchedCount !== 1) {
      // classified as interrupted before completion was recorded: the classification stands
      logger.warn({ batchDetailId, claimId }, "[BatchProcessJob] claim lost before completion was recorded");
      return { success: false, interrupted: true, message: "Batch was classified as interrupted before its completion was recorded", processed: totalProcessed, failed: totalFailed };
    }

    await publishBatchProgressEvent({
      eventType: "batch.process.completed.v1",
      tenantId: tenantId || batch.tenantId || null,
      batchDetailId,
      queuedBy: batch.queuedBy,
      createdBy: batch.createdBy,
      batchName: batch.description || "",
      referenceNumber: batch.referenceNumber || "",
      description: batch.description || "",
      payload: {
        status: "processed",
        processedTransactions: totalProcessed,
        failedTransactions: totalFailed,
        totalTransactions,
      },
    });

    return {
      success: true,
      processed: totalProcessed,
      failed: totalFailed,
      results: allResults,
      errors: allErrors.length ? allErrors : undefined,
    };
  } catch (error) {
    const errMsg = error.message || String(error);
    logger.error({ batchDetailId, err: errMsg }, "[BatchProcessJob] error");
    await BatchDetail.updateOne(
      owned,
      {
        $set: {
          batchStatus: "failed",
          processingFailedAt: new Date(),
          processingFailureReason: errMsg,
          requiresReconciliation: true,
          processingCompletedAt: new Date(),
          totalTransactions,
          processedTransactions: totalProcessed,
          failedTransactions: totalFailed,
        },
      }
    );

    await publishBatchProgressEvent({
      eventType: "batch.process.completed.v1",
      tenantId: tenantId || batch.tenantId || null,
      batchDetailId,
      queuedBy: batch.queuedBy,
      createdBy: batch.createdBy,
      batchName: batch.description || "",
      referenceNumber: batch.referenceNumber || "",
      description: batch.description || "",
      payload: {
        status: "failed",
        processedTransactions: totalProcessed,
        failedTransactions: totalFailed,
        totalTransactions,
        message: errMsg,
      },
    });
    return {
      success: false,
      message: errMsg,
      processed: totalProcessed,
      failed: totalFailed,
      errors: allErrors.length ? allErrors : undefined,
    };
  }
}
