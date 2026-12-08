import "dotenv/config";
import assert from "node:assert/strict";
import { AcumaticaClient } from "../src/lib/acumaticaClient";

async function main() {
  const originalFetch = globalThis.fetch;
  const client = new AcumaticaClient();
  client.getToken = async () => "synthetic-not-a-real-token";
  const request = (client as unknown as { request: (url: string, init: RequestInit, ms: number) => Promise<unknown> }).request.bind(client);
  try {
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), "https://erp.invalid/timeout-test");
      // Simulate received headers followed by a stalled body.
      const stream = new ReadableStream({ start(controller) {
        init!.signal!.addEventListener("abort", () => controller.error(new DOMException("This operation was aborted", "AbortError")), { once: true });
      } });
      return new Response(stream, { status: 200 });
    };
    await assert.rejects(request("https://erp.invalid/timeout-test", { method: "PUT" }, 25), (error: any) => {
      assert.equal(error.name, "AbortError");
      assert.equal(error.responseBody.operation, "PUT");
      assert.equal(error.responseBody.endpoint, "/timeout-test");
      assert.equal(error.responseBody.timeoutMs, 25);
      assert(error.responseBody.elapsedMs >= 20);
      assert.equal(error.responseBody.abortReason, "request_timeout");
      return true;
    });
    globalThis.fetch = async () => new Response('{"OpportunityID":{"value":"OP-TEST"}}');
    assert.deepEqual(await request("https://erp.invalid/timeout-test", { method: "GET" }, 1000), { OpportunityID: { value: "OP-TEST" } });
    globalThis.fetch = async () => new Response("invalid fields", { status: 422 });
    await assert.rejects(request("https://erp.invalid/timeout-test", { method: "PUT" }, 1000), (e: any) => e.status === 422);
    console.log(JSON.stringify({ passed: true, headersThenStalledBodyAborted: true, timeoutDiagnosticsPreserved: true, liveHttpCalls: 0 }));
  } finally { globalThis.fetch = originalFetch; }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
