import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as revisions from "../src/lib/smsConsentRevision";
import * as processor from "../src/lib/deliveryContactOptInAttributes";
import type { DeliveryContactOptInAttributeState } from "../src/lib/deliveryContactOptInAttributes";

const root = join(process.cwd(), "..");
const nativeRequire = createRequire(join(process.cwd(), "package.json"));
function mockedModule(path: string, mocks: Record<string, unknown>) {
  const output = ts.transpileModule(readFileSync(join(root, path), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} as any };
  runInNewContext(output, { module, exports: module.exports, process, URL, Request, Response,
    require: (name: string) => name in mocks ? mocks[name] : nativeRequire(name) });
  return module.exports;
}

async function main() {
  // Nothing imported here constructs a real DB, Service Bus, or ERP client.
  const jobs = new Map<string, any>();
  const states = new Map<string, revisions.SmsConsentRevision>();
  const sent: any[] = [];
  let tail = Promise.resolve();
  let held = false;
  async function acquire() {
    const previous = tail;
    let release!: () => void;
    tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    assert.equal(held, false);
    held = true;
    return () => { held = false; release(); };
  }
  const db: any = {
    job: {
      findUnique: async ({ where }: any) => jobs.get(where.id) ?? null,
      create: async ({ data }: any) => { assert(held); const row = { ...structuredClone(data), result: null }; jobs.set(data.id, row); return row; },
    },
    $queryRaw: async (sql: TemplateStringsArray, ...values: any[]) => {
      assert(held);
      if (sql.join("").includes("pg_advisory")) return [];
      assert(sql.join("").includes("contact_sms_consent_states"));
      return states.has(values[0]) ? [{ state: structuredClone(states.get(values[0])) }] : [];
    },
    $executeRaw: async (sql: TemplateStringsArray, ...values: any[]) => {
      assert(held);
      if (sql.join("").includes("INSERT")) states.set(values[0], JSON.parse(values[2]));
      return 1;
    },
    $transaction: async (fn: any) => { const release = await acquire(); try { return await fn(db); } finally { release(); } },
  };
  const gatewayJobs = mockedModule("gateway/src/lib/jobs.ts", {
    "../../../prisma/generated/client": { Prisma: { JsonNull: null } },
    "@/lib/logger": { log() {} }, "@/lib/prisma": { prisma: db },
    "@/lib/env": { env: { queueName: "test", deliveryQueueName: "test" } },
    "@/lib/serviceBus": { getQueueSender: () => ({ sendMessages: async (message: any) => { assert(!held); sent.push(message); } }) },
    "@/lib/stockItemLookupOutcome": {}, "../../../worker/src/lib/smsConsentRevision": revisions,
  });
  const route = mockedModule("gateway/src/app/api/erp/jobs/delivery/contact-opt-in-attributes/route.ts", {
    "next/server": { NextResponse: Response }, zod: nativeRequire("../gateway/node_modules/zod"),
    "@/lib/jobs": gatewayJobs, "@/lib/env": { env: { deliveryQueueName: "test" } },
    "@/lib/auth": { assertInternalBearer: (req: Request) => { if (req.headers.get("authorization") !== "Bearer mocked-delivery") throw new Response(null, { status: 401 }); } },
  });
  const event = (id: string, optIn: boolean, time: string, actionId = id) => ({
    contactId: "123", smsOptIn: optIn, source: optIn ? "twilio_start" : "twilio_stop", reason: "mocked",
    smsConsent: { eventId: id, actionId, phone: "+13035551234", occurredAt: time },
  });
  const stop = event("stop", false, "2026-11-30T10:00:00.000Z");
  const start = event("start", true, "2026-11-30T10:00:01.000Z");
  const enqueue = (payload: any) => gatewayJobs.enqueueContactConsent({ type: "ERP_UPDATE_DELIVERY_CONTACT_OPT_IN_ATTRIBUTES", payload });
  const post = (body: any, authorized = true) => route.POST(new Request("http://mock/api", {
    method: "POST", headers: { authorization: authorized ? "Bearer mocked-delivery" : "bad", "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  assert.equal((await post(start, false)).status, 401);
  assert.equal((await post({ ...start, smsConsent: undefined })).status, 400);
  assert.equal((await post({ ...start, source: "twilio_stop" })).status, 400);
  assert.equal((await post({ ...start, emailOptIn: true })).status, 400);
  assert.equal((await post({ ...start, phoneCallOptIn: true })).status, 400);
  assert.equal((await post({ ...start, smsConsent: { ...start.smsConsent, optIn: false } })).status, 400);
  assert.equal((await post({ ...start, smsConsent: { ...start.smsConsent, phone: "3035551234" } })).status, 400);
  assert.equal((await post({ ...start, smsConsent: { ...start.smsConsent, occurredAt: "bad" } })).status, 400);
  assert.equal((await post({ ...start, dryRun: true })).status, 400);
  await assert.rejects(() => enqueue({ ...start, dryRun: true }), /no longer support dry-run/);
  assert.equal(states.size, 0);
  const stopped = await enqueue(stop);
  const started = await enqueue(start);
  assert.equal("dryRun" in jobs.get(started.jobId).payload, false);
  assert.equal(started.smsRevision, 2);
  const persistedStart = jobs.get(started.jobId);
  persistedStart.payload.smsConsent = Object.fromEntries(Object.entries(persistedStart.payload.smsConsent).reverse());
  const duplicate = await enqueue(start);
  assert.equal(duplicate.jobId, started.jobId);
  assert.equal(duplicate.reused, true, "JSONB key reordering must not conflict on action retry");
  assert.equal(states.get("123")!.revision, 2);
  assert.equal((await post({ ...start, reason: "conflict" })).status, 409);
  const delayed = await enqueue(event("delayed-stop", false, stop.smsConsent.occurredAt));
  assert.equal(delayed.smsRevision, 0);
  const repair = await enqueue(event("start", true, start.smsConsent.occurredAt, "start:retry"));
  assert.equal(repair.smsRevision, 2, "same episode correction keeps consent revision");
  assert.equal(states.get("123")!.current.actionId, "start:retry");
  const tie = revisions.advanceSmsConsent(states.get("123")!, event("tie-stop", false, start.smsConsent.occurredAt).smsConsent, false);
  assert.equal(tie.superseded, false, "STOP wins timestamp tie");
  assert.equal(revisions.advanceSmsConsent(tie.state, start.smsConsent, true).superseded, true);
  assert.equal(revisions.advanceSmsConsent(tie.state, event("tie-stop-2", false, start.smsConsent.occurredAt).smsConsent, false).superseded, true);
  assert.throws(() => revisions.advanceSmsConsent(states.get("123")!, { ...start.smsConsent, occurredAt: "2026-11-30T12:00:00.000Z" }, true), /Immutable/);

  let reads = 0, writes = 0, failReadback = false;
  let email = false, phoneCall = false;
  let lastPut: Record<string, { value: string }> = {};
  let sms = false, phones = ["(303) 555-1234"];
  const client = {
    fetchDeliveryContactOptInAttributeStates: async (): Promise<DeliveryContactOptInAttributeState[]> => {
      assert(held, "ERP GET must hold contact lock"); reads++;
      return [{ contactId: "123", phones, smsOptIn: { exposed: true, value: failReadback ? false : sms },
        emailOptIn: { exposed: true, value: email }, phoneCallOptIn: { exposed: true, value: phoneCall } }];
    },
    putDeliveryContactOptInAttributes: async (body: any) => {
      assert(held, "ERP PUT must hold contact lock"); writes++;
      lastPut = body.custom.Contact;
      if (lastPut.AttributeCONTEXT) sms = lastPut.AttributeCONTEXT.value === "Opt-In";
      if (lastPut.AttributeCONEMAIL) email = lastPut.AttributeCONEMAIL.value === "Opt-In";
      if (lastPut.AttributeCONPHONE) phoneCall = lastPut.AttributeCONPHONE.value === "Opt-In";
      return { status: 200, body };
    },
  };
  const coordinator = mockedModule("worker/src/lib/contactConsentCoordinator.ts", {
    pg: { Client: class {
      release?: () => void;
      async connect() {}
      async query(sql: string, args: any[]) {
        if (sql.includes("pg_advisory_unlock")) { this.release!(); this.release = undefined; return { rows: [] }; }
        if (sql.includes("pg_advisory_lock")) { this.release = await acquire(); return { rows: [] }; }
        if (sql.includes("FROM jobs")) return { rows: jobs.has(args[0]) ? [jobs.get(args[0])] : [] };
        if (sql.includes("FROM contact_sms_consent_states")) { assert(held); return { rows: states.has(args[0]) ? [{ state: states.get(args[0]) }] : [] }; }
        assert(sql.startsWith("SET ")); return { rows: [] };
      }
      async end() { assert.equal(this.release, undefined); }
    } },
    "./deliveryContactOptInAttributes": processor, "./smsConsentRevision": revisions,
  });
  const oldUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://mock:mock@invalid/mock";
  try {
    const run = (id: string) => coordinator.processCoordinatedContactConsent(id, client);
    assert.equal((await run(stopped.jobId)).status, "superseded");
    assert.equal((await run(delayed.jobId)).status, "superseded");
    assert.equal((await run(started.jobId)).status, "superseded");
    const legacy = await enqueue({ contactId: "123", smsOptIn: false, source: "legacy", reason: "legacy", dryRun: false });
    assert.equal((await run(legacy.jobId)).status, "superseded");
    assert.equal(reads, 0); assert.equal(writes, 0);
    const result = await run(repair.jobId);
    assert.equal(result.status, "written"); assert.equal(result.verification.verified, true);
    assert.equal(result.verification.after["Contact.AttributeCONTEXT"].value, true);
    assert.equal((await run(repair.jobId)).status, "already_current");
    email = true; phoneCall = true;
    const mixed = await enqueue({ contactId: "123", smsOptIn: false, emailOptIn: false,
      phoneCallOptIn: false, source: "legacy", reason: "legacy mixed opt-out", dryRun: false });
    const mixedResult = await run(mixed.jobId);
    assert.equal(mixedResult.status, "written"); assert.equal(mixedResult.smsSuperseded, true);
    assert.equal(mixedResult.verification.verified, true);
    assert.equal(mixedResult.verification.after["Contact.AttributeCONEMAIL"].value, false);
    assert.equal(mixedResult.verification.after["Contact.AttributeCONPHONE"].value, false);
    assert.deepEqual(Object.keys(lastPut).sort(), ["AttributeCONEMAIL", "AttributeCONPHONE"]);
    assert.equal(sms, true, "stale mixed SMS opt-out must not overwrite START");
    assert.equal(email, false); assert.equal(phoneCall, false);
    const mixedAlready = await run(mixed.jobId);
    assert.equal(mixedAlready.status, "already_false"); assert.equal(mixedAlready.smsSuperseded, true);
    assert.equal(mixedAlready.verification.verified, true);
    phones = ["3035559999"];
    assert.equal((await run(repair.jobId)).reason, "contact_phone_mismatch");
    phones = ["3035551234"]; sms = false; failReadback = true;
    const failed = await run(repair.jobId);
    assert.equal(failed.reason, "verification_failed"); assert.equal(failed.verification.verified, false);
    failReadback = false;
    // Hold an old STOP inside ERP while a START enqueue waits on the same contact lock.
    states.clear(); sms = true;
    const stop2 = await enqueue(event("stop2", false, "2026-11-30T11:00:00.000Z"));
    let enter!: () => void, finish!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const finishRead = new Promise<void>(resolve => { finish = resolve; });
    const baseFetch = client.fetchDeliveryContactOptInAttributeStates;
    let pause = true;
    client.fetchDeliveryContactOptInAttributeStates = async () => { if (pause) { pause = false; enter(); await finishRead; } return baseFetch(); };
    const pendingStop = run(stop2.jobId);
    await entered;
    const pendingStart = enqueue(event("start2", true, "2026-11-30T11:00:01.000Z"));
    await Promise.resolve(); assert.equal(states.get("123")!.current.eventId, "stop2");
    finish(); await pendingStop;
    const next = await pendingStart;
    await run(next.jobId);
    assert.equal(sms, true);
    const before = writes;
    assert.equal((await run(stop2.jobId)).status, "superseded"); assert.equal(writes, before);
    jobs.clear();
    assert.equal(states.get("123")!.current.eventId, "start2", "history cleanup must not delete desired state");

    // A newer START on B must not hide an older-in-time but new-for-A opt-out.
    states.clear(); sms = false; phones = ["3035551234", "3035555678"];
    const phoneB = (id: string, time: string) => {
      const payload = event(id, true, time);
      payload.smsConsent.phone = "+13035555678";
      return payload;
    };
    const startB = await enqueue(phoneB("start-b", "2026-11-30T14:00:00.000Z"));
    assert.equal((await run(startB.jobId)).status, "written"); assert.equal(sms, true);
    const delayedA = { ...event("21610-a", false, "2026-11-30T12:00:00.000Z"), source: "twilio_21610" };
    const stopA = await enqueue(delayedA);
    assert.equal(stopA.smsRevision, 2, "older cross-phone event is accepted when current for its phone");
    assert.equal((await run(stopA.jobId)).status, "written"); assert.equal(sms, false);
    const repeatA = await enqueue({ ...delayedA, smsConsent: { ...delayedA.smsConsent, actionId: "21610-a:repair" } });
    assert.equal(repeatA.smsRevision, 2);
    assert.equal((await run(repeatA.jobId)).status, "already_false");
    const laterB = await enqueue(phoneB("start-b-later", "2026-11-30T15:00:00.000Z"));
    // Even if ERP drifted true, blocked START must repair false, not just skip A's superseded job.
    sms = true;
    const blocked = await run(laterB.jobId);
    assert.equal(blocked.status, "refused"); assert.equal(blocked.reason, "sms_contact_has_opted_out_phone");
    assert.equal(blocked.effectiveStatus, "written"); assert.equal(blocked.requestedSmsOptIn, true);
    assert.equal(blocked.effectiveSmsOptIn, false); assert.equal(blocked.verification.verified, true);
    assert.equal(blocked.verification.after["Contact.AttributeCONTEXT"].value, false);
    assert.equal(sms, false);
    assert.equal((await run(stopA.jobId)).status, "superseded");
    const staleA = await enqueue(event("old-stop-a", false, "2026-11-30T11:00:00.000Z"));
    assert.equal(staleA.smsRevision, 0); assert.equal((await run(staleA.jobId)).status, "superseded");
    const newA = await enqueue(event("start-a", true, "2026-11-30T13:00:00.000Z"));
    assert(newA.smsRevision > 0, "START A orders against A, not newer START B");
    assert.equal((await run(newA.jobId)).status, "written"); assert.equal(sms, true);
    assert.equal(states.get("123")!.phones["+13035555678"].eventId, "start-b-later");

    // A queued STOP remains effective when another phone START supersedes its job before it runs.
    states.clear(); sms = true;
    const pendingA = await enqueue(event("pending-stop-a", false, "2026-11-30T16:00:00.000Z"));
    const pendingB = await enqueue(phoneB("pending-start-b", "2026-11-30T17:00:00.000Z"));
    const writesBefore = writes;
    assert.equal((await run(pendingA.jobId)).status, "superseded"); assert.equal(writes, writesBefore);
    assert.equal((await run(pendingB.jobId)).status, "refused"); assert.equal(sms, false);
    assert.equal((await run(pendingB.jobId)).effectiveStatus, "already_false");

    // Historical A opt-out must stop blocking when ERP removes A from this contact.
    phones = ["(303) 555-5678"];
    const reassigned = await enqueue(phoneB("start-b-after-a-removed", "2026-11-30T18:00:00.000Z"));
    const reassignedResult = await run(reassigned.jobId);
    assert.equal(reassignedResult.status, "written"); assert.equal(reassignedResult.verification.verified, true);
    assert.equal(reassignedResult.blockingPhones.length, 0); assert.equal(sms, true);
    assert.equal(states.get("123")!.phones["+13035551234"].optIn, false, "retain historical A ordering state");
    // Reassigning A makes its uncleared opt-out effective again on the next START job.
    phones = ["3035551234", "3035555678"];
    const restoredA = await enqueue(phoneB("start-b-a-restored", "2026-11-30T19:00:00.000Z"));
    assert.equal((await run(restoredA.jobId)).status, "refused"); assert.equal(sms, false);
  } finally {
    if (oldUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = oldUrl;
  }
  assert(sent.length > 0);
  console.log("SMS consent synchronization validation passed: mocked auth/route, durable enqueue, action dedupe, per-phone ordering/contact opt-out aggregation, revisions/ties, stale/legacy suppression, phone guards, verified START readback, failure, history isolation, and enqueue/worker lock serialization. No live calls.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
