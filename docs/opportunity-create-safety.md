# Opportunity Creation Safety

## What Changes

Specbooks keeps using POST `/api/specbooks/opportunities` and polling the returned
job ID. No client change is required. The response remains HTTP 202 with `jobId`.

The gateway binds a canonical JSON SHA-256 fingerprint to a job in the existing
`idempotency_keys` table. JSON object key order does not matter. Array order,
case, whitespace inside values, numeric strings versus numbers, and actual field
changes remain significant. Payloads are not modified before writing to ERP.
Caller-provided keys are honored and also bound to the automatic fingerprint.
Reusing a caller key for another payload returns HTTP 409.

Postgres transaction-scoped advisory locks and the existing unique constraint
serialize claims across gateway instances. Historical identical payloads are
adopted rather than creating another job. Only the claim that creates a new job
enqueues it. An unconfirmed enqueue keeps its identity and requires operator
review instead of silently creating a replacement.

## No Time-Based Permission To Replay

Before transmitting an opportunity PUT, the worker atomically reserves
`opportunity-dispatch:v1:<jobId>` in the existing idempotency table. Only the first
reservation may issue the PUT. Redelivery can perform read-only reconciliation,
but it cannot issue a second PUT, even if the first request is still running.
The reservation is never removed automatically, including after a definitive
validation error. Retry authorization requires operator review.

The automatic identity has no expiry, including failed or resolved jobs. A timeout,
resolution status, deployment, or new caller key is not proof an ERP write failed.
Deleting a key alone does not authorize a new write: historical matching payloads
are still detected. A deliberate identical new opportunity needs operator review
and an explicit business identity decision, not a random field or retry key.

Before a new PUT, the worker reads opportunities with the same customer and subject.
Surrounding subject whitespace is ignored during lookup and comparison, never changed
in the submitted payload. Exactly one complete match can be returned without writing.
An existing quote with different, nonempty product lines can be excluded only when its
explicitly timezone-qualified LastModifiedDateTime predates the earliest queued
submission for that customer/project (including failures and changed payloads).
Its immutable ID becomes part of the pre-write baseline and cannot be attributed to
the new PUT during reconciliation. Missing or recent timestamps, empty lines, and
same-line metadata mismatches still require manual review. This is evidence of an
older quote, not a timeout expiry or permission to replay a previous dispatch.

After a timeout, network failure, malformed success response, or server error, the
worker performs one bounded read-only reconciliation. It only recovers automatically
when a single new opportunity matches every supplied field and every product line.
Matching preserves duplicate line counts, ignores line ordering, and compares numeric
price/quantity values numerically. Unknown, changed, or omitted saved fields fail closed.
The response remains the existing Acumatica opportunity object, not a new response shape.

If no complete match is visible yet, the read fails, or several matches exist, the
outcome remains uncertain. There is NO second PUT. Read-back can miss a save that
finishes later; operators must inspect ERP before retrying. The request's endpoint,
timeout, elapsed time, job ID, and observed candidate IDs are retained when available.

## Review Flow

1. Inspect the original job payload, error/result, and candidate opportunity IDs.
2. Search Acumatica by customer and subject. Check all lines, quantities, prices,
   classifications, and downstream use. A missing response is not a missing record.
3. If one correct opportunity exists, reconcile the job to that record under the
   approved operational procedure. If duplicates exist, choose the keeper and
   arrange cleanup in ERP; do not automatically delete or cancel either.
4. Only when a write is proven not to have occurred may an operator authorize
   clearing its opportunity dispatch reservation and requeueing the existing job.
   Coordinate this with any execution-ownership rules also in use. Never reset a
   possibly running write or send a new job merely because time has elapsed.

Different payloads have different fingerprints. This is not an ERP-side unique
external-reference constraint and cannot promise exactly-once creation across
arbitrary changed submissions or other integrations. The customer/subject preflight
is an additional safeguard, not a distributed ERP transaction.

## Validation And Rollout

Run from `worker`:

```powershell
npm.cmd exec -- tsx scripts/validate-opportunity-create-safety.ts
npm.cmd run build
```

`validate-opportunity-create-postgres.ts` requires an explicitly named disposable
loopback database via `TEST_OPPORTUNITY_DATABASE_URL`. It races 15 independent Prisma
clients against actual Postgres, checks conflicting caller keys, and verifies historical
timeout adoption. Never point it at the production database.

An optional second argument is a local audit JSON containing `sourceJob.payload`;
this runs the same fake-ERP cases using a real payload without live writes.
The in-memory concurrency fixture models database serialization. The separate disposable
Postgres test exercises real transactions and advisory locks, but is not a production
gateway load test.

The standalone release uses the existing production schema and adds no migration.
Its opportunity-specific dispatch reservation does not depend on the independent,
uncommitted execution-ownership or analytics stack. Those changes and migrations
are deliberately excluded from this release and preserved in the working tree.

Deploy the gateway protection before enabling the worker's recovery path. Verify
the same request reuses one job ID, candidate reads work on the production endpoint,
and no second PUT is emitted for an uncertain outcome. Do not use Kern as a live
creation test: OP16213 and OP16214 already exist and require operator review.
