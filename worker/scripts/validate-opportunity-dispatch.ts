import assert from "node:assert/strict";
import type { PrismaClient } from "../../prisma/generated/client";
import { processQueuedOpportunityCreate } from "../src/lib/opportunityCreateDispatch";
import { OpportunityCreateUncertainError } from "../src/lib/createOpportunity";

async function main() {
  const payload = { Subject: { value: "Synthetic" }, BusinessAccount: { value: "BA-TEST" }, Products: [] };
  const reservations = new Set<string>();
  const db = { $queryRaw: async () => [{ earliest: new Date("2026-12-08T18:19:07.324Z") }], idempotencyKey: { create: async ({ data }: any) => {
    if (reservations.has(data.key)) throw Object.assign(new Error("Already dispatched"), { code: "P2002" });
    reservations.add(data.key); return data;
  } } } as unknown as PrismaClient;
  let puts = 0;
  let unblock!: () => void;
  const blocker = new Promise<void>(resolve => { unblock = resolve; });
  let entered!: () => void;
  const firstPut = new Promise<void>(resolve => { entered = resolve; });
  const saved = { ...payload, id: "saved", OpportunityID: { value: "OP-TEST" } };
  let committed = false;
  const writer = {
    findOpportunityCreateCandidates: async () => committed ? [saved] : [],
    createOpportunity: async () => { puts++; entered(); await blocker; committed = true; return saved; }
  };
  const first = processQueuedOpportunityCreate(payload, writer, db, "job-1", "specbooks");
  await firstPut;
  await assert.rejects(processQueuedOpportunityCreate(payload, writer, db, "job-1", "specbooks"), OpportunityCreateUncertainError);
  assert.equal(puts, 1);
  unblock(); assert.equal(await first, saved);
  assert.equal(await processQueuedOpportunityCreate(payload, writer, db, "job-1", "specbooks"), saved);
  assert.equal(puts, 1);
  const failed = { findOpportunityCreateCandidates: async () => [], createOpportunity: async () => { puts++; throw new DOMException("Aborted", "AbortError"); } };
  await assert.rejects(processQueuedOpportunityCreate(payload, failed, db, "job-2", "specbooks"), OpportunityCreateUncertainError);
  await assert.rejects(processQueuedOpportunityCreate(payload, failed, db, "job-2", "specbooks"), OpportunityCreateUncertainError);
  assert.equal(puts, 2);
  console.log(JSON.stringify({ passed: true, overlappingReceiptsPutCount: 1, timeoutRedeliveryPutCount: 1, liveWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
