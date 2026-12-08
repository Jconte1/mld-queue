import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "../../prisma/generated/client";
import { claimOpportunityCreate, opportunityCreateKey, OpportunityCreateConflictError } from "../../gateway/src/lib/opportunityCreateIdentity";
import { processSafeOpportunityCreate, opportunityMatchesPayload, OpportunityCreateUncertainError } from "../src/lib/createOpportunity";

type Row = Record<string, any>;
const sample = { Subject: { value: "Safety fixture" }, BusinessAccount: { value: "BA0000001" },
  Products: [{ InventoryID: { value: "ITEM-A" }, Qty: { value: 1 }, UnitPrice: { value: "10.00" }, Category: { value: "Kitchen" } },
    { InventoryID: { value: "ITEM-A" }, Qty: { value: 2 }, UnitPrice: { value: "10.00" }, Category: { value: "Bath" } }],
  ContactID: {} };

function database(initial: Row[] = []) {
  const jobs: Row[] = structuredClone(initial);
  const keys: Row[] = [];
  const locks: bigint[] = [];
  let tail = Promise.resolve();
  const tx = {
    $queryRaw: async (_sql: unknown, lock: bigint) => { locks.push(lock); },
    job: {
      findFirst: async ({ where }: any) => jobs.find(j => j.vendorId === where.vendorId && j.type === where.type && isDeepStrictEqual(j.payload, where.payload.equals)) ?? null,
      create: async ({ data }: any) => { jobs.push(structuredClone(data)); return { id: data.id }; }
    },
    idempotencyKey: {
      findMany: async ({ where }: any) => keys.filter(k => k.vendorId === where.vendorId && where.key.in.includes(k.key))
        .map(k => ({ ...k, job: jobs.find(j => j.id === k.jobId)! })),
      create: async ({ data }: any) => { keys.push(data); return data; }
    }
  };
  const client = { $transaction: async (action: any) => {
    // Model the database serialization boundary; production obtains transaction-scoped advisory locks.
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    const snapshot = { jobs: structuredClone(jobs), keys: structuredClone(keys) };
    try { return await action(tx); } catch (error) {
      jobs.splice(0, jobs.length, ...snapshot.jobs); keys.splice(0, keys.length, ...snapshot.keys); throw error;
    } finally { release(); }
  } } as unknown as PrismaClient;
  return { client, jobs, keys, locks };
}

function saved(payload: Row, id = "saved-1"): Row {
  return { ...structuredClone(payload), id, OpportunityID: { value: `OP-${id}` },
    Products: payload.Products.map((row: Row) => ({ ...structuredClone(row), UnitPrice: { value: Number(row.UnitPrice.value) } })) };
}

async function validate(payload: Row) {
  const clone = structuredClone(payload);
  assert.equal(opportunityCreateKey(payload), opportunityCreateKey(Object.fromEntries(Object.entries(payload).reverse())));
  assert.notEqual(opportunityCreateKey(payload), opportunityCreateKey({ ...payload, Subject: { value: "different" } }));
  const db = database();
  const sequential = [];
  for (let i = 0; i < 15; i++) sequential.push(await claimOpportunityCreate(db.client, payload));
  assert.equal(db.jobs.length, 1);
  assert.equal(sequential.filter(x => !x.reused).length, 1);
  assert.equal(new Set(sequential.map(x => x.jobId)).size, 1);
  const concurrentDb = database();
  const concurrent = await Promise.all(Array.from({ length: 15 }, (_, i) => claimOpportunityCreate(concurrentDb.client, payload, `caller-${i}`)));
  assert.equal(concurrentDb.jobs.length, 1);
  assert.equal(concurrent.filter(x => !x.reused).length, 1);
  assert.equal(new Set(concurrent.map(x => x.jobId)).size, 1);
  assert.equal(concurrentDb.locks.length, 30);
  await assert.rejects(claimOpportunityCreate(concurrentDb.client, { ...payload, Subject: { value: "changed" } }, "caller-0"), OpportunityCreateConflictError);
  await assert.rejects(claimOpportunityCreate(db.client, payload, opportunityCreateKey(payload)), OpportunityCreateConflictError);
  for (const status of ["queued", "processing", "succeeded", "failed", "resolved"]) {
    const legacy = database([{ id: "legacy", type: "CREATE_OPPORTUNITY", vendorId: "specbooks", status, payload }]);
    const claim = await claimOpportunityCreate(legacy.client, payload);
    assert.deepEqual(claim, { jobId: "legacy", reused: true });
    assert.equal(legacy.jobs.length, 1);
  }
  const complete = saved(payload);
  assert(opportunityMatchesPayload(payload, complete));
  assert(opportunityMatchesPayload(payload, { ...complete, Products: [...complete.Products].reverse() }));
  assert(!opportunityMatchesPayload(payload, { ...complete, Products: complete.Products.slice(1) }));
  const wrongQuantity = structuredClone(complete); wrongQuantity.Products[0].Qty = { value: 999 };
  assert(!opportunityMatchesPayload(payload, wrongQuantity));
  const wrongPrice = structuredClone(complete); wrongPrice.Products[0].UnitPrice = { value: "0.01" };
  assert(!opportunityMatchesPayload(payload, wrongPrice));
  const wrongCategory = structuredClone(complete); wrongCategory.Products[0].Category = { value: "wrong" };
  assert(!opportunityMatchesPayload(payload, wrongCategory));
  let puts = 0;
  const abort = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  const normal = await processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => [], createOpportunity: async () => { puts++; return complete; }
  });
  assert.equal(normal, complete); assert.equal(puts, 1);
  puts = 0;
  await processSafeOpportunityCreate(payload, { findOpportunityCreateCandidates: async () => [complete], createOpportunity: async () => { puts++; } });
  assert.equal(puts, 0);
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => [{ ...complete, Products: [] }],
    createOpportunity: async () => { puts++; }
  }), OpportunityCreateUncertainError);
  assert.equal(puts, 0);
  await assert.rejects(processSafeOpportunityCreate(payload, { findOpportunityCreateCandidates: async () => [complete, saved(payload, "saved-2")], createOpportunity: async () => { puts++; } }), OpportunityCreateUncertainError);
  assert.equal(puts, 0);
  for (const failure of [abort, new TypeError("fetch failed"), Object.assign(new Error("Server error"), { status: 500 })]) {
    puts = 0; let reads = 0;
    const recovered = await processSafeOpportunityCreate(payload, {
      findOpportunityCreateCandidates: async () => ++reads === 1 ? [] : [complete],
      createOpportunity: async () => { puts++; throw failure; }
    });
    assert.equal(recovered, complete); assert.equal(puts, 1); assert.equal(reads, 2);
  }
  for (const candidates of [[], [{ ...complete, Products: complete.Products.slice(1) }], [complete, saved(payload, "saved-2")]]) {
    puts = 0; let reads = 0;
    await assert.rejects(processSafeOpportunityCreate(payload, {
      findOpportunityCreateCandidates: async () => ++reads === 1 ? [] : candidates,
      createOpportunity: async () => { puts++; throw abort; }
    }), OpportunityCreateUncertainError);
    assert.equal(puts, 1);
  }
  // A previously existing but incomplete record cannot be misattributed to the new write.
  let reads = 0; puts = 0;
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => ++reads === 1 ? [{ ...complete, Products: [] }] : [complete],
    createOpportunity: async () => { puts++; throw abort; }
  }), OpportunityCreateUncertainError);
  assert.equal(puts, 0);
  reads = 0;
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => { if (++reads === 1) return []; throw Error("read unavailable"); },
    createOpportunity: async () => { throw abort; }
  }), OpportunityCreateUncertainError);
  reads = 0;
  const invalid = Object.assign(new Error("Invalid business account"), { status: 422 });
  await assert.rejects(processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: async () => { reads++; return []; }, createOpportunity: async () => { throw invalid; }
  }), error => error === invalid);
  assert.equal(reads, 1);
  assert.deepEqual(payload, clone);
  console.log(JSON.stringify({ passed: true, productLines: payload.Products.length, sequentialSubmissions: 15,
    concurrentSubmissions: 15, createdJobsPerSet: 1, realErpWrites: 0, realDatabaseWrites: 0 }));
}

async function main() {
  await validate(sample);
  const fixture = process.argv[2];
  if (fixture) {
    const report = JSON.parse(readFileSync(fixture, "utf8"));
    await validate(report.sourceJob.payload);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
