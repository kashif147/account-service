# Idempotency

In-memory cache (5-minute TTL), applied via the `idempotency()` middleware using the
`Idempotency-Key` header (8–128 chars). The cache key is the trusted tenant + user + method/route +
`Idempotency-Key` (never the raw client key alone), only 2xx responses are cached (replayed with
their original status), and nothing is cached when the request has no trusted tenant — so the
middleware must stay mounted after the auth middleware. There is no HTTP endpoint to clear it.

Two separate header names carry idempotency data through this codebase — check which one a given
code path actually reads before assuming the other one applies:

- `context`/`forwardedInternalContext` middleware reads `x-idempotency-key` into `req.ctx`.
- The `idempotency()` middleware reads `Idempotency-Key` (no `x-` prefix, different casing).

Sending the wrong header name for a given endpoint means idempotency silently doesn't apply — there
is no error, the request just gets processed as if no key were sent.

## Persistent idempotency keys (Manual Payment Entry, P0 fix 2026-12-28)

`POST /batch-details/add-profile/:id` does **not** use the in-memory middleware above. It requires
`idempotencyKey` in the JSON body (the gateway's CORS allow-list does not include an
`Idempotency-Key` header): 8-128 of `[A-Za-z0-9._:-]`, else 400 `IDEMPOTENCY_KEY_REQUIRED`. The key is
claimed in `idempotencyRecords` (`models/idempotencyRecord.model.js`, unique
`{tenantId, scope, key}`, no TTL, index created explicitly in `config/db.js` because `autoIndex` is
off in production) with the request's fingerprint (batch, membership number, amountCents), and stored
on the batch payment (`batchPayments[].idempotencyKey`). The payment is pushed with one conditional
update (`"batchPayments.idempotencyKey": {$ne: key}`), so a retry, double click or concurrent
duplicate adds at most one entry (200, `replayed: true` on repeats); the same key with other details
is 409 `IDEMPOTENCY_KEY_REUSED`; a new key is a new payment even with identical details. The HTTP
server listens before `connectDB` ends, so the handler fails closed: until the unique index is
confirmed (`ensureIdempotencyIndexes()`, also retried on demand) it returns 503
`IDEMPOTENCY_STORE_UNAVAILABLE` before claiming or writing anything. Matrix:
`src/tests/manualPaymentDuplicate.test.mjs` and `manualPaymentIdempotencyGate.test.mjs` (real router,
throwaway mongod).
