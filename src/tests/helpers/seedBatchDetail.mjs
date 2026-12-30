// Test fixtures create a batch the way production does (batch maintenance, 2026-12-30): inside the maintenance
// guard's transaction. A batch created outside it is refused by the model (batch.detail.model.js).
export async function seedBatchDetail(BatchDetail, doc) {
  const { withBatchEntryGuard } = await import("../../services/batch.maintenance.service.js");
  const [batch] = await withBatchEntryGuard((session) => BatchDetail.create([doc], { session }));
  return batch;
}
