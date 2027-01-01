/**
 * D9 (P1, owner 2027-01-02): a portal application payment is accepted only at the membership category's CATALOGUE
 * price. Before, the guard ignored priceSource, so for a category without a catalogue price it accepted the
 * resolver's hard-coded default (EUR 500.00 for most categories) as the membership fee. Real resolver
 * (getMembershipPricing) on a throwaway single-node replica set; fictional data only.
 *
 *   env -u RABBIT_URL -u RABBITMQ_URL -u MONGO_URI -u MONGODB_URI npm run test:node -- src/tests/paymentGuardCatalogueOnly.test.mjs
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";

const { startLedgerDb, TENANT } = await import("./helpers/ledgerTestDb.mjs");
const { stop } = await startLedgerDb("d9_payment_guard");
const { default: Product } = await import("../models/product.model.js");
const { default: Pricing } = await import("../models/pricing.model.js");
const { getMembershipPricing } = await import("../handlers/application.approval.listener.js");
const { assertIntentAuthorized } = await import("../services/paymentIntentGuard.service.js");
after(stop);

beforeEach(async () => {
  await Product.collection.deleteMany({});
  await Pricing.collection.deleteMany({});
});

async function addProduct(id, name, price, tenantId = TENANT) {
  await Product.collection.insertOne({ _id: id, tenantId, code: id.toUpperCase(), name, isDeleted: false, isActive: true });
  await Pricing.collection.insertOne({ tenantId, productId: id, price, isDeleted: false, isActive: true, effectiveFrom: new Date("2020-01-01"), effectiveTo: null });
}

const PORTAL = { userType: "PORTAL", internalRequest: false, req: {} };
function pay(amount, { category = "General All Grades", paymentType = "Credit Card", tenantId = TENANT } = {}) {
  const metadata = { membershipCategory: "client value (ignored)", applicationId: "app-d9" };
  return assertIntentAuthorized(
    {
      parsed: { amount, purpose: "subscriptionFee" },
      metadata,
      applicationId: "app-d9",
      isApplicationPayment: true,
      isEventRegistrationPayment: false,
      ctx: { tenantId },
      caller: PORTAL,
    },
    { getMembershipPricing, fetchMyApplicationSubscription: async () => ({ membershipCategory: category, paymentType }) },
  );
}
const refusedNoPrice = (e) => e.status === 400 && /No payable catalogue price/.test(e.message);

test("no catalogue price: the default fee (EUR 500.00) is refused, nothing else is accepted either", async () => {
  await assert.rejects(pay(50000), refusedNoPrice);
  await assert.rejects(pay(30000, { category: "Associate" }), refusedNoPrice, "the Associate default (EUR 300.00) too");
  await assert.rejects(pay(12500, { paymentType: "Direct Debit" }), refusedNoPrice, "a quarterly instalment of the default too");
});

test("catalogue price: accepted (card: annual; other payment types: annual or the quarterly instalment); other amounts refused", async () => {
  await addProduct("gag", "General All Grades", 32600);
  const ok = await pay(32600);
  assert.equal(ok.annualFee, 32600);
  await assert.rejects(pay(50000), (e) => e.status === 400 && /does not match/.test(e.message), "the default is not the fee when a price exists");
  const dd = await pay(8150, { paymentType: "Direct Debit" });
  assert.deepEqual(dd.allowed, [8150, 32600]);
});

test("a partial product match ('Retired Associate' for an Associate application) is not the Associate price", async () => {
  await addProduct("ret", "Retired Associate", 1000);
  await assert.rejects(pay(1000, { category: "Associate" }), refusedNoPrice);
  await assert.rejects(pay(30000, { category: "Associate" }), refusedNoPrice);
});

test("a price only in another tenant is not payable in this tenant", async () => {
  await addProduct("b-gag", "General All Grades", 77700, "tenant-b-fictional");
  await assert.rejects(pay(77700), refusedNoPrice);
  await assert.rejects(pay(50000), refusedNoPrice);
});

test("unchanged: a no-fee category (catalogue-free, honorary) takes no payment", async () => {
  await assert.rejects(pay(50000, { category: "Honorary" }), refusedNoPrice);
});
