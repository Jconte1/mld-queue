import assert from "node:assert/strict";
import { Socket } from "node:net";
import { writeAndVerifyThankYou } from "../src/lib/thankYouWriteback";

Object.defineProperty(Socket.prototype, "connect", { value: () => { throw Error("Validation forbids sockets"); } });
const config = { baseUrl: "https://erp.invalid", endpointName: "Default", endpointVersion: "24.200.001", token: "fixture" };
const row = { OrderNbr: { value: "FIXTURE" }, OrderType: { value: "SO" }, custom: { Document: { AttributeTHANKYOU: { value: true } } } };
async function main() {
  let passed = 0;
  for (const scenario of ["saved", "legacy_unique", "false", "missing", "wrong_number", "wrong_type", "ambiguous", "get_failed", "put_failed", "invalid"] as const) {
    const methods: string[] = [];
    const request: typeof fetch = async (input, options) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "erp.invalid");
      assert.equal(options?.cache, "no-store");
      methods.push(options?.method ?? "GET");
      if (options?.method === "PUT") {
        const payload = JSON.parse(String(options.body));
        assert.equal(payload.custom.Document.AttributeTHANKYOU.value, true);
        assert.equal(payload.OrderNbr.value, "FIXTURE");
        return new Response("{}", { status: scenario === "put_failed" ? 422 : 200 });
      }
      assert.equal(url.searchParams.get("$custom"), "Document.AttributeTHANKYOU");
      assert.equal(url.searchParams.get("$top"), "2");
      assert.equal(url.searchParams.get("$filter"), `OrderNbr eq 'FIXTURE'${scenario === "legacy_unique" ? "" : " and OrderType eq 'SO'"}`);
      const saved = structuredClone(row);
      if (scenario === "false") saved.custom.Document.AttributeTHANKYOU.value = false;
      if (scenario === "wrong_number") saved.OrderNbr.value = "OTHER";
      if (scenario === "wrong_type") saved.OrderType.value = "PL";
      return Response.json(scenario === "missing" ? [] : scenario === "ambiguous" ? [saved, saved] : [saved], { status: scenario === "get_failed" ? 500 : 200 });
    };
    const run = () => writeAndVerifyThankYou(config, scenario === "invalid" ? "bad'number" : "fixture", scenario === "legacy_unique" ? undefined : "so", request);
    if (["saved", "legacy_unique"].includes(scenario)) {
      const result = await run();
      assert.equal(result.verification.verified, true);
      assert.equal(result.verification.orderType, "SO");
      assert.equal(result.verification.value, true);
      assert.ok(Number.isFinite(Date.parse(result.verification.verifiedAt)));
    } else await assert.rejects(run);
    assert.deepEqual(methods, scenario === "invalid" ? [] : scenario === "put_failed" ? ["PUT"] : ["PUT", "GET"]);
    passed++;
  }
  // Also exercise the actual client adapter used by ERP_MARK_THANK_YOU_SENT.
  for (const key of ["AZURE_SERVICEBUS_CONNECTION_STRING", "SPECBOOKS_QUEUE_NAME", "DATABASE_URL", "ACUMATICA_CLIENT_ID", "ACUMATICA_CLIENT_SECRET", "ACUMATICA_USERNAME", "ACUMATICA_PASSWORD"]) process.env[key] = "isolated-fixture";
  process.env.ACUMATICA_BASE_URL = config.baseUrl;
  const { AcumaticaClient } = await import("../src/lib/acumaticaClient");
  const client = new AcumaticaClient();
  client.getToken = async () => "fixture-token";
  const methods: string[] = [];
  globalThis.fetch = async (input, options) => {
    assert.equal(new URL(String(input)).hostname, "erp.invalid");
    methods.push(options?.method ?? "GET");
    return Response.json(options?.method === "PUT" ? {} : [row]);
  };
  const verified = await client.markThankYouSent("FIXTURE", "SO");
  assert.equal((verified.verification as { verified: boolean }).verified, true);
  assert.deepEqual(methods, ["PUT", "GET"]); passed++;
  console.log(JSON.stringify({ ok: true, passed, liveErpCalls: 0, databaseWrites: 0 }));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
