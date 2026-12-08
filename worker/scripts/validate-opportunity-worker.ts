import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { PrismaClient } from "../../prisma/generated/client";
import { Semaphore, TokenBucket } from "../src/lib/throttle";
import { jobRetryDecision } from "../src/lib/jobRetry";
import { jobFailureStatus } from "../src/lib/jobFailureStatus";
import * as creation from "../src/lib/createOpportunity";
import * as dispatch from "../src/lib/opportunityCreateDispatch";

const url = new URL(process.env.TEST_OPPORTUNITY_DATABASE_URL ?? "postgresql://invalid");
assert(url.hostname === "127.0.0.1" && url.port && url.username === "validation" &&
  /^\/opportunity_safety_disposable_[a-z0-9_]+$/.test(url.pathname), "Disposable opportunity database required");
const p = new PrismaClient({ datasources: { db: { url: url.toString() } } });
async function main() {
  const root = resolve(__dirname, "../..");
  const nativeRequire = createRequire(resolve(root, "worker/package.json"));
  const payload = { Subject: { value: "Worker fixture" }, BusinessAccount: { value: "BA-TEST" }, Products: [] };
  const result = { ...payload, id: "erp-synthetic", OpportunityID: { value: "OP-TEST" } };
  let puts = 0; let failSettlement = false;
  let operation: () => Promise<unknown> = async () => { puts++; return result; };
  let callback!: (message: unknown) => Promise<void>;
  const receiver = { subscribe: (handlers: any) => { callback = handlers.processMessage; },
    completeMessage: async () => { if (failSettlement) { failSettlement = false; throw Error("ETIMEDOUT settlement acknowledgement"); } },
    abandonMessage: async () => {}, deadLetterMessage: async () => {} };
  const mocks: Record<string, unknown> = {
    "@azure/service-bus": { ServiceBusClient: class { createReceiver() { return receiver; } createSender() { return { sendMessages: async () => { throw Error("No broker sends permitted"); } }; } } },
    "../../prisma/generated/client": nativeRequire(resolve(root, "prisma/generated/client")),
    "./lib/prisma": { prisma: p }, "./lib/logger": { log: () => {} },
    "./lib/env": { env: { queueName: "fixture", maxJobAttempts: 3, globalMaxConcurrency: 2, vendorMaxConcurrency: 2,
      vendorMaxRpm: 10000, globalMaxRpm: 10000 } },
    "./lib/throttle": { Semaphore, TokenBucket }, "./lib/jobRetry": { jobRetryDecision }, "./lib/jobFailureStatus": { jobFailureStatus },
    "./lib/createOpportunity": creation, "./lib/opportunityCreateDispatch": dispatch,
    "./lib/acumaticaClient": { isTransientError: (e: Error) => e.message.includes("ETIMEDOUT"), AcumaticaClient: class {
      findOpportunityCreateCandidates = async () => []; createOpportunity = () => operation();
    } }
  };
  const compiled = ts.transpileModule(readFileSync(resolve(root, "worker/src/worker.ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  const module = { exports: {} as { startWorker: () => Promise<void> } };
  runInNewContext(compiled, { module, exports: module.exports, process, console, Date, URL, Error, DOMException, setTimeout, clearTimeout,
    require: (name: string) => name in mocks ? mocks[name] : name.startsWith("./lib/") ? {} : nativeRequire(name) });
  await module.exports.startWorker();
  const job = async () => {
    const id = randomUUID();
    await p.job.create({ data: { id, vendorId: "specbooks", type: "CREATE_OPPORTUNITY", payload } });
    return id;
  };
  const receive = (id: string) => callback({ body: { jobId: id, type: "CREATE_OPPORTUNITY", vendorId: "specbooks", payload }, deliveryCount: 0 });
  const success = await job(); failSettlement = true;
  await receive(success); await receive(success);
  assert.equal(puts, 1); assert.equal((await p.job.findUniqueOrThrow({ where: { id: success } })).status, "succeeded");
  operation = async () => { puts++; throw new DOMException("This operation was aborted", "AbortError"); };
  const timedOut = await job(); await receive(timedOut); await receive(timedOut);
  assert.equal(puts, 2);
  const failed = await p.job.findUniqueOrThrow({ where: { id: timedOut } });
  assert.equal(failed.status, "failed");
  assert.equal((failed.result as any).name, "OpportunityCreateUncertainError");
  let unblock!: () => void; let entered!: () => void;
  const suspended = new Promise<void>(resolve => { unblock = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  operation = async () => { puts++; entered(); await suspended; return result; };
  const racing = await job(); const first = receive(racing); await started;
  await receive(racing); unblock(); await first;
  assert.equal(puts, 3);
  assert.equal((await p.job.findUniqueOrThrow({ where: { id: racing } })).status, "succeeded");
  console.log(JSON.stringify({ passed: true, actualWorkerCallback: true, timeoutAndRedeliveryPuts: 1,
    concurrentReceiptPuts: 1, settlementFailureResultPreserved: true, liveErpCalls: 0, liveBrokerCalls: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => p.$disconnect());
