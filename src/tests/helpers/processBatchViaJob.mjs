// Test helper: post a batch's payments through the REAL batch job (protocol 2), as production does: the
// batch is queued, then claimed and processed by runBatchProcessing. Returns its result
// ({ success, processed, failed, results: [{ docNo, paymentId }], errors }).
export async function processBatchViaJob(BatchDetail, batchId, tenantId) {
  await BatchDetail.updateOne({ _id: batchId, tenantId }, { $set: { batchStatus: "queued" } });
  const { runBatchProcessing } = await import("../../services/batch.process.job.service.js");
  return runBatchProcessing(String(batchId), tenantId, {});
}
