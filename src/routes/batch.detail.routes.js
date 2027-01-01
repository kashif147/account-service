import express from "express";
import { ensureAuthenticated, tenantContextWarn } from "../middlewares/auth.js";
import { defaultPolicyMiddleware } from "../middlewares/policy.middleware.js";
import { requireCrmUser } from "../middlewares/callerScope.middleware.js";
import { requireFinanceWrite } from "../middlewares/financePermission.middleware.js";
import { uploadSingleOptional } from "../middlewares/upload.mw.js";
// batch maintenance: every batch write route answers 503 BATCH_MAINTENANCE while maintenance is not open and
// is counted as in-flight batch work for the drain acknowledgement
import { batchWriteRoute } from "../services/batch.maintenance.service.js";
import {
  createBatchDetail,
  deleteBatchDetail,
  getBatchDetailById,
  getAllBatchDetails,
  getRecentManualPayments,
  resolveBatchException,
  addPaymentToBatch,
  excludeBatchPaymentsToExceptions,
  processBatchDetail,
  resetBatchValidation,
  getBatchQueueStats,
} from "../controllers/batch.detail.controller.js";

const router = express.Router();

router.use(ensureAuthenticated, tenantContextWarn);

// CRM staff only (403 CRM_ONLY in the standard envelope), then the PDP permission.
const requireCrm = requireCrmUser;

router.post(
  "/",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  uploadSingleOptional,
  batchWriteRoute(createBatchDetail)
);

router.get(
  "/queue-stats",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "read"),
  getBatchQueueStats
);

router.get(
  "/",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "read"),
  getAllBatchDetails
);

router.post(
  "/add-profile/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  batchWriteRoute(addPaymentToBatch)
);

router.post(
  "/exclude-payments/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  batchWriteRoute(excludeBatchPaymentsToExceptions)
);

router.post(
  "/resolve-exception/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  batchWriteRoute(resolveBatchException)
);

router.post(
  "/process/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  batchWriteRoute(processBatchDetail)
);

// finance resets a batch that failed validation before posting (nothing posted is re-established first)
router.post(
  "/reset-validation/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  requireFinanceWrite,
  batchWriteRoute(resetBatchValidation)
);

router.delete(
  "/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "create"),
  batchWriteRoute(deleteBatchDetail)
);

router.get(
  "/:batchDetailId/recent-manual-payments",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "read"),
  getRecentManualPayments
);

router.get(
  "/:batchDetailId",
  requireCrm,
  defaultPolicyMiddleware.requirePermission("accounts.journals", "read"),
  getBatchDetailById
);

export default router;
