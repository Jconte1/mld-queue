import assert from "node:assert/strict";
import { PrismaClient } from "../../prisma/generated/client";
import { Client } from "pg";
import { claimOpportunityCreate, OpportunityCreateConflictError } from "../../gateway/src/lib/opportunityCreateIdentity";

const url = new URL(process.env.TEST_OPPORTUNITY_DATABASE_URL ?? "postgresql://invalid");
assert(url.hostname === "127.0.0.1" && url.port && url.username === "validation" &&
  /^\/opportunity_safety_disposable_[a-z0-9_]+$/.test(url.pathname), "Explicit disposable local opportunity database required");
const payload = { Subject: { value: "Synthetic integration fixture" }, BusinessAccount: { value: "BA-TEST" },
  Products: [{ InventoryID: { value: "TEST-ONLY" }, Qty: { value: 1 } }] };

async function main() {
  const sql = new Client({ connectionString: url.toString() });
  await sql.connect();
  const client = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  try {
    assert.equal((await sql.query("SELECT tablename FROM pg_tables WHERE schemaname='public'")).rowCount, 0);
    await sql.query(`CREATE TYPE "JobType" AS ENUM ('CREATE_OPPORTUNITY');
      CREATE TYPE "JobStatus" AS ENUM ('queued','processing','succeeded','failed','resolved');
      CREATE TABLE jobs (id TEXT PRIMARY KEY, "vendorId" TEXT NOT NULL, type "JobType" NOT NULL,
        status "JobStatus" NOT NULL DEFAULT 'queued', "entityKey" TEXT, payload JSONB, result JSONB, error TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE idempotency_keys ("vendorId" TEXT NOT NULL, key TEXT NOT NULL, "jobId" TEXT NOT NULL REFERENCES jobs(id),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY ("vendorId",key));`);
    const clients = Array.from({ length: 15 }, () => new PrismaClient({ datasources: { db: { url: url.toString() } } }));
    try {
      const claims = await Promise.all(clients.map((c, i) => claimOpportunityCreate(c, payload, `caller-${i}`)));
      assert.equal(new Set(claims.map(c => c.jobId)).size, 1);
      assert.equal(claims.filter(c => !c.reused).length, 1);
      assert.equal(await client.job.count(), 1);
      assert.equal(await client.idempotencyKey.count(), 16);
      await assert.rejects(claimOpportunityCreate(client, { ...payload, Subject: { value: "Different" } }, "caller-0"), OpportunityCreateConflictError);
      for (const status of ["queued", "processing", "failed", "resolved", "succeeded"] as const) {
        await client.job.updateMany({ data: { status } });
        assert.equal((await claimOpportunityCreate(client, payload)).jobId, claims[0].jobId);
        assert.equal(await client.job.count(), 1);
      }
      const historicalPayload = { ...payload, Subject: { value: "Historical timeout" } };
      await client.job.create({ data: { id: "historical", vendorId: "specbooks", type: "CREATE_OPPORTUNITY",
        status: "failed", payload: historicalPayload, error: "This operation was aborted" } });
      assert.deepEqual(await claimOpportunityCreate(client, historicalPayload), { jobId: "historical", reused: true });
      // Same explicit key, different bodies: one winner, one conflict, no orphan second job.
      const race = await Promise.allSettled(["A", "B"].map(suffix => claimOpportunityCreate(client,
        { ...payload, Subject: { value: `Race ${suffix}` } }, "shared-caller-key")));
      assert.equal(race.filter(x => x.status === "fulfilled").length, 1);
      assert.equal(race.filter(x => x.status === "rejected" && x.reason instanceof OpportunityCreateConflictError).length, 1);
      assert.equal(await client.job.count(), 3);
      console.log(JSON.stringify({ passed: true, independentPrismaClients: 15, concurrentIdenticalJobsCreated: 1,
        crossPayloadCallerKeyRace: "one winner, one conflict", historicalTimeoutReused: true, liveErpCalls: 0 }));
    } finally { await Promise.all(clients.map(c => c.$disconnect())); }
  } finally { await client.$disconnect(); await sql.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
