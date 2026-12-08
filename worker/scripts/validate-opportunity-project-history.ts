import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { processSafeOpportunityCreate, opportunityMatchesPayload, OpportunityCreateUncertainError } from "../src/lib/createOpportunity";
import { processQueuedOpportunityCreate } from "../src/lib/opportunityCreateDispatch";
import type { PrismaClient } from "../../prisma/generated/client";

async function main() {
  const fixture = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const payload = fixture.sourceJob.payload;
  const old = fixture.opportunities[0].record;
  const context = { earliestSubmissionAt: new Date(fixture.sourceJob.createdAt) };
  const untouched = structuredClone(payload);
  const complete = { ...structuredClone(payload), id: "synthetic-new", OpportunityID: { value: "OP-SYNTHETIC" },
    Subject: { value: payload.Subject.value.trim() } };
  assert(opportunityMatchesPayload(payload, complete));
  assert(!opportunityMatchesPayload(payload, old));
  let puts = 0;
  const result = await processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => [old],
    createOpportunity: async input => { assert.deepEqual(input, untouched); puts++; return complete; }
  }, "fixture", () => true, context);
  assert.equal(result, complete); assert.equal(puts, 1);
  for (const timestamp of [undefined, "invalid", "2026-12-08T18:19:07.324", context.earliestSubmissionAt.toISOString(),
    new Date(context.earliestSubmissionAt.getTime() + 1).toISOString()]) {
    await assert.rejects(processSafeOpportunityCreate(payload, {
      findOpportunityCreateCandidates: async () => [{ ...old, LastModifiedDateTime: { value: timestamp } }],
      createOpportunity: async () => { throw Error("PUT must not occur"); }
    }, "fixture", () => true, context), OpportunityCreateUncertainError);
  }
  // A metadata mismatch on otherwise identical lines must not become a new quote.
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => [{ ...complete, ClassID: { value: "DIFFERENT" }, LastModifiedDateTime: old.LastModifiedDateTime }],
    createOpportunity: async () => { throw Error("PUT must not occur"); }
  }, "fixture", () => true, context), OpportunityCreateUncertainError);
  for (const recoverable of [true, false]) {
    let reads = 0; let writes = 0;
    const action = processSafeOpportunityCreate(payload, {
      findOpportunityCreateCandidates: async () => ++reads === 1 || !recoverable ? [old] : [old, complete],
      createOpportunity: async () => { writes++; throw new DOMException("Aborted", "AbortError"); }
    }, "fixture", () => true, context);
    if (recoverable) assert.equal(await action, complete);
    else await assert.rejects(action, OpportunityCreateUncertainError);
    assert.equal(writes, 1);
  }
  const keys = new Set<string>();
  const db = { $queryRaw: async () => [{ earliest: context.earliestSubmissionAt }], idempotencyKey: {
    create: async ({ data }: any) => {
      if (keys.has(data.key)) throw Object.assign(Error("Already dispatched"), { code: "P2002" });
      keys.add(data.key); return data;
    }
  } } as unknown as PrismaClient;
  let committed = false; let writes = 0;
  const writer = { findOpportunityCreateCandidates: async () => committed ? [old, complete] : [old],
    createOpportunity: async () => { writes++; committed = true; return complete; } };
  for (let i = 0; i < 15; i++) assert.equal(await processQueuedOpportunityCreate(payload, writer, db, "fixture", "specbooks"), complete);
  assert.equal(writes, 1);
  let timedOutWrites = 0;
  const timedOut = { findOpportunityCreateCandidates: async () => [old],
    createOpportunity: async () => { timedOutWrites++; throw new DOMException("Aborted", "AbortError"); } };
  for (let i = 0; i < 2; i++) await assert.rejects(processQueuedOpportunityCreate(payload, timedOut, db, "timeout", "specbooks"), OpportunityCreateUncertainError);
  assert.equal(timedOutWrites, 1);
  // An old baseline record changing during the PUT cannot be claimed as its result.
  let reads = 0;
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => ++reads === 1 ? [old] : [{ ...complete, id: old.id }],
    createOpportunity: async () => { throw new DOMException("Aborted", "AbortError"); }
  }, "baseline", () => true, context), OpportunityCreateUncertainError);
  if (process.argv[3]) {
    const kern = JSON.parse(readFileSync(process.argv[3], "utf8"));
    await assert.rejects(processSafeOpportunityCreate(kern.sourceJob.payload, {
      findOpportunityCreateCandidates: async () => kern.opportunities.map((x: any) => x.record),
      createOpportunity: async () => { throw Error("Kern PUT must not occur"); }
    }, "kern", () => true, { earliestSubmissionAt: new Date("2026-12-07T22:28:03.559Z") }), OpportunityCreateUncertainError);
  }
  assert.deepEqual(payload, untouched);
  console.log(JSON.stringify({ passed: true, sourceJobId: fixture.sourceJob.id, submittedLines: payload.Products.length,
    historicalLines: old.Products.length, historicalOpportunity: old.OpportunityID.value,
    repeatedSubmissions: 15, simulatedPuts: writes, timeoutRedeliveryPuts: timedOutWrites, realErpWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
