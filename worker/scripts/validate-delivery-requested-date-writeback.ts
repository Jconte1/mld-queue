import fs from "node:fs";
import path from "node:path";

import {
  buildDeliveryRequestedDateAcumaticaPayload,
  buildDeliveryRequestedDateDryRunResult,
  evaluateDeliveryRequestedDateWritebackLiveGate,
  processDeliveryRequestedDateJob,
  type DeliveryRequestedDateAcumaticaClient,
  type DeliveryRequestedDatePayload,
} from "../src/lib/deliveryRequestedDate";

function assertEqual<T>(actual: T, expected: T, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

function assert(condition: boolean, label: string) {
  if (!condition) throw new Error(label);
}

function resultReason(value: unknown) {
  return typeof value === "object" && value !== null && "reason" in value
    ? String((value as { reason?: unknown }).reason)
    : null;
}

function payload(
  overrides: Partial<DeliveryRequestedDatePayload> = {}
): DeliveryRequestedDatePayload {
  return {
    orderType: "SO",
    orderNumber: "SO40466",
    deliveryConfirmationId: "dc_123",
    deliveryGroupId: "dg_123",
    originalDeliveryDate: "2026-10-07",
    requestedDeliveryDate: "2026-10-14",
    lineNumbers: [1, 3],
    source: "WEBPAGE",
    dryRun: true,
    requestedAt: "2026-08-27T12:00:00.000Z",
    ...overrides,
  };
}

function field(value: unknown) {
  return { value };
}

function orderRow(params: {
  orderType?: string;
  orderNumber?: string;
  lines?: Array<Record<string, unknown>>;
} = {}) {
  return {
    id: "order-entity-id",
    OrderType: field(params.orderType ?? "SO"),
    OrderNbr: field(params.orderNumber ?? "SO40466"),
    Hold: field(false),
    Details:
      params.lines ??
      [
        {
          id: "line-1",
          LineNbr: field(1),
          InventoryID: field("ITEM-1"),
          RequestedOn: field("2026-10-07T00:00:00.000Z"),
        },
        {
          id: "line-3",
          LineNbr: field(3),
          InventoryID: field("ITEM-3"),
          RequestedOn: field("2026-10-07"),
        },
        {
          id: "line-8",
          LineNbr: field(8),
          InventoryID: field("OTHER-8"),
          RequestedOn: field("2026-11-01"),
        },
      ],
  };
}

function updatedOrderRow() {
  return orderRow({
    lines: [
      {
        id: "line-1",
        LineNbr: field(1),
        InventoryID: field("ITEM-1"),
        RequestedOn: field("2026-10-14T00:00:00.000Z"),
      },
      {
        id: "line-3",
        LineNbr: field(3),
        InventoryID: field("ITEM-3"),
        RequestedOn: field("2026-10-14"),
      },
      {
        id: "line-8",
        LineNbr: field(8),
        InventoryID: field("OTHER-8"),
        RequestedOn: field("2026-11-01"),
      },
    ],
  });
}

function mockClient(
  rows: Record<string, unknown>[] | null = [orderRow()],
  verificationRows: Record<string, unknown>[] | null = [updatedOrderRow()]
) {
  const calls: { fetch: number; put: Array<Record<string, unknown>> } = { fetch: 0, put: [] };
  const client: DeliveryRequestedDateAcumaticaClient = {
    async fetchDeliverySalesOrderFull() {
      calls.fetch += 1;
      if (calls.fetch > 1) return verificationRows ?? [];
      return rows ?? [];
    },
    async putDeliveryRequestedDateLines(writePayload) {
      calls.put.push(writePayload);
      return { status: 200, body: { ok: true } };
    },
  };

  return { client, calls };
}

function projectFile(relativePath: string) {
  return fs.readFileSync(path.join(process.cwd(), "..", relativePath), "utf8");
}

async function main() {
  const centralDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit",
  });
  for (const [date, offset] of [
    ["2026-12-28", "-06:00"],
    ["2026-07-28", "-05:00"],
    ["2026-03-08", "-06:00"],
    ["2026-03-09", "-05:00"],
    ["2026-11-01", "-05:00"],
    ["2026-11-02", "-06:00"],
    ["2027-01-01", "-06:00"],
  ]) {
    const shaped = buildDeliveryRequestedDateAcumaticaPayload(payload({ requestedDeliveryDate: date }));
    const details = shaped.Details as Array<{ RequestedOn: { value: string } }>;
    for (const detail of details) {
      assertEqual(detail.RequestedOn.value, `${date}T00:00:00${offset}`, `target midnight ${date}`);
      assertEqual(centralDate.format(new Date(detail.RequestedOn.value)), date, `ERP calendar date ${date}`);
    }
  }
  assertEqual(
    centralDate.format(new Date("2026-12-28T00:00:00-05:00")),
    "2026-12-27",
    "reproduce the SO38056 winter date regression"
  );
  const winterOrder = (date: string) => orderRow({ lines: [
    { id: "line-1", LineNbr: field(1), RequestedOn: field(`${date}T00:00:00-06:00`) },
  ] });
  const winterClient = mockClient([winterOrder("2026-12-10")], [winterOrder("2026-12-28")]);
  const winterResult = await processDeliveryRequestedDateJob(payload({
    dryRun: false, originalDeliveryDate: "2026-12-10", requestedDeliveryDate: "2026-12-28", lineNumbers: [1],
  }), winterClient.client, {});
  assertEqual(winterResult.status, "written", "winter date verifies after write");
  const shiftedClient = mockClient([winterOrder("2026-12-10")], [winterOrder("2026-12-27")]);
  const shiftedResult = await processDeliveryRequestedDateJob(payload({
    dryRun: false, originalDeliveryDate: "2026-12-10", requestedDeliveryDate: "2026-12-28", lineNumbers: [1],
  }), shiftedClient.client, {});
  assertEqual(resultReason(shiftedResult), "requested_date_verification_failed", "previous-day readback fails closed");

  const dryRunClient = mockClient();
  const dryRunResult = await processDeliveryRequestedDateJob(payload(), dryRunClient.client, {});
  assertEqual(dryRunResult.status, "dry_run", "dry-run status");
  assertEqual(dryRunClient.calls.fetch, 0, "dry-run fetch calls");
  assertEqual(dryRunClient.calls.put.length, 0, "dry-run put calls");

  const dryRunShape = buildDeliveryRequestedDateDryRunResult(payload());
  assertEqual(dryRunShape.fields["Details[].RequestedOn"], "2026-10-14T00:00:00-05:00", "dry-run date format");
  assert(
    !Object.prototype.hasOwnProperty.call(dryRunShape.acumaticaPayload, "RequestedOn"),
    "dry-run payload must not update header RequestedOn"
  );

  const disabled = mockClient();
  const disabledResult = await processDeliveryRequestedDateJob(payload({ dryRun: false }), disabled.client, {});
  const explicitlyDisabled = mockClient();
  const explicitlyDisabledResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    explicitlyDisabled.client,
    { ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "false" }
  );
  assertEqual(disabledResult.status, "written", "missing env defaults to live write status");
  assertEqual(disabled.calls.fetch, 2, "missing env defaults to live write fetch calls");
  assertEqual(disabled.calls.put.length, 3, "missing env defaults to live write put calls");
  assertEqual(explicitlyDisabledResult.status, "live_write_refused", "disabled guard status");
  assertEqual(resultReason(explicitlyDisabledResult), "live_writeback_disabled", "disabled guard reason");
  assertEqual(explicitlyDisabled.calls.fetch, 0, "disabled guard fetch calls");
  assertEqual(explicitlyDisabled.calls.put.length, 0, "disabled guard put calls");

  const enabledNoAllowlist = mockClient();
  const enabledNoAllowlistResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    enabledNoAllowlist.client,
    { ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true" }
  );
  assertEqual(enabledNoAllowlistResult.status, "written", "enabled without allowlist defaults to live status");
  assertEqual(enabledNoAllowlist.calls.fetch, 2, "enabled without allowlist fetch calls");

  const allowlistMismatch = mockClient();
  const allowlistMismatchResult = await processDeliveryRequestedDateJob(
    payload({ orderNumber: "SO99999", dryRun: false }),
    allowlistMismatch.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOWED_ORDER_NBRS: "SO40466",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOWED_ORDER_TYPES: "SO",
    }
  );
  assertEqual(allowlistMismatchResult.status, "live_write_refused", "allowlist mismatch status");
  assertEqual(allowlistMismatch.calls.fetch, 0, "allowlist mismatch fetch calls");

  const gate = evaluateDeliveryRequestedDateWritebackLiveGate(
    { orderType: "SO", orderNumber: "SO40466" },
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOWED_ORDER_NBRS: "SO40466",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOWED_ORDER_TYPES: "SO",
    }
  );
  assert(gate.allowedByLiveWriteGate, "matching order number and type should pass live gate");

  const allowAll = mockClient();
  const allowAllResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    allowAll.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(allowAllResult.status, "written", "allow-all live write status");
  assertEqual(allowAll.calls.fetch, 2, "allow-all fetch calls");
  assertEqual(allowAll.calls.put.length, 3, "allow-all put calls");
  assertEqual(allowAll.calls.put[0].id, "order-entity-id", "hold-on payload includes parent id");
  assertEqual(
    JSON.stringify({
      OrderType: allowAll.calls.put[0].OrderType,
      OrderNbr: allowAll.calls.put[0].OrderNbr,
      Hold: allowAll.calls.put[0].Hold,
    }),
    JSON.stringify({
      OrderType: { value: "SO" },
      OrderNbr: { value: "SO40466" },
      Hold: { value: true },
    }),
    "allow-all first put sets hold before detail update"
  );
  assertEqual(
    JSON.stringify({
      OrderType: allowAll.calls.put[1].OrderType,
      OrderNbr: allowAll.calls.put[1].OrderNbr,
      Details: allowAll.calls.put[1].Details,
    }),
    JSON.stringify({
      OrderType: { value: "SO" },
      OrderNbr: { value: "SO40466" },
      Details: [
        {
          LineNbr: { value: 1 },
          RequestedOn: { value: "2026-10-14T00:00:00-05:00" },
          id: "line-1",
        },
        {
          LineNbr: { value: 3 },
          RequestedOn: { value: "2026-10-14T00:00:00-05:00" },
          id: "line-3",
        },
      ],
    }),
    "allow-all Acumatica payload keys"
  );
  assertEqual(allowAll.calls.put[1].id, "order-entity-id", "live write payload includes parent order entity id");
  assert(
    (allowAll.calls.put[1].Details as Array<Record<string, unknown>>).every((line) => typeof line.id === "string"),
    "live write payload must include child detail ids"
  );
  assert(
    !JSON.stringify(allowAll.calls.put[1]).includes("OTHER-8"),
    "write payload must not include unrelated order lines"
  );
  assert(
    !Object.prototype.hasOwnProperty.call(allowAll.calls.put[1], "RequestedOn"),
    "write payload must not include header RequestedOn"
  );
  assertEqual(allowAll.calls.put[2].id, "order-entity-id", "hold-restore payload includes parent id");
  assertEqual(
    JSON.stringify({
      OrderType: allowAll.calls.put[2].OrderType,
      OrderNbr: allowAll.calls.put[2].OrderNbr,
      Hold: allowAll.calls.put[2].Hold,
    }),
    JSON.stringify({
      OrderType: { value: "SO" },
      OrderNbr: { value: "SO40466" },
      Hold: { value: false },
    }),
    "allow-all third put restores original hold state"
  );

  const explicitPayloadShape = buildDeliveryRequestedDateAcumaticaPayload(payload(), [
    {
      lineNbr: 1,
      id: "line-1",
      requestedOnExposed: true,
      requestedOnRaw: "2026-10-07",
      requestedOnDateKey: "2026-10-07",
      inventoryId: "ITEM-1",
    },
  ]);
  const explicitDetails = explicitPayloadShape.Details as Array<Record<string, unknown>>;
  assertEqual(
    explicitDetails[0].id,
    "line-1",
    "explicit payload builder includes detail id"
  );

  const missingLine = mockClient([
    orderRow({ lines: [{ id: "line-1", LineNbr: field(1), RequestedOn: field("2026-10-07") }] }),
  ]);
  const missingLineResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    missingLine.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(missingLineResult.status, "blocked_line_not_found", "missing target line status");
  assertEqual(missingLine.calls.put.length, 0, "missing target line put calls");

  const missingLineId = mockClient([
    orderRow({
      lines: [
        { id: "line-1", LineNbr: field(1), RequestedOn: field("2026-10-07") },
        { LineNbr: field(3), RequestedOn: field("2026-10-07") },
      ],
    }),
  ]);
  const missingLineIdResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    missingLineId.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(
    missingLineIdResult.status,
    "blocked_line_identity_not_exposed",
    "missing target line id status"
  );
  assertEqual(missingLineId.calls.put.length, 0, "missing target line id put calls");

  const missingRequestedOn = mockClient([
    orderRow({
      lines: [
        { id: "line-1", LineNbr: field(1) },
        { id: "line-3", LineNbr: field(3), RequestedOn: field("2026-10-07") },
      ],
    }),
  ]);
  const missingRequestedOnResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    missingRequestedOn.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(missingRequestedOnResult.status, "blocked_requested_on_not_exposed", "RequestedOn not exposed status");
  assertEqual(missingRequestedOn.calls.put.length, 0, "RequestedOn not exposed put calls");

  const stale = mockClient([
    orderRow({
      lines: [
        { id: "line-1", LineNbr: field(1), RequestedOn: field("2026-10-08") },
        { id: "line-3", LineNbr: field(3), RequestedOn: field("2026-10-07") },
      ],
    }),
  ]);
  const staleResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    stale.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(staleResult.status, "blocked_stale_line_requested_on", "stale RequestedOn status");
  assertEqual(stale.calls.put.length, 0, "stale RequestedOn put calls");

  const verificationFailed = mockClient([orderRow()], [orderRow()]);
  const verificationFailedResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    verificationFailed.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(verificationFailedResult.status, "failed", "verification mismatch fails status");
  assertEqual(
    resultReason(verificationFailedResult),
    "requested_date_verification_failed",
    "verification mismatch reason"
  );
  assertEqual(verificationFailed.calls.fetch, 2, "verification mismatch fetch count");
  assertEqual(verificationFailed.calls.put.length, 3, "verification mismatch bracketed write calls");

  const alreadyApplied = mockClient([
    orderRow({
      lines: [
        { id: "line-1", LineNbr: field(1), RequestedOn: field("2026-10-14") },
        { id: "line-3", LineNbr: field(3), RequestedOn: field("2026-10-14") },
      ],
    }),
  ]);
  const alreadyAppliedResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    alreadyApplied.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(alreadyAppliedResult.status, "skipped_existing_value", "already applied status");
  assertEqual(alreadyApplied.calls.put.length, 0, "already applied put calls");

  const noOrder = mockClient(null);
  const noOrderResult = await processDeliveryRequestedDateJob(
    payload({ dryRun: false }),
    noOrder.client,
    {
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ENABLED: "true",
      ACUMATICA_REQUESTED_DATE_WRITEBACK_ALLOW_ALL: "true",
    }
  );
  assertEqual(noOrderResult.status, "blocked_sales_order_not_found", "sales order not found status");

  assert(
    projectFile("prisma/schema.prisma").includes("ERP_UPDATE_DELIVERY_REQUESTED_DATE"),
    "Prisma JobType includes requested-date job"
  );
  assert(
    fs.existsSync(
      path.join(
        process.cwd(),
        "..",
        "prisma",
        "migrations",
        "20260827120000_add_delivery_requested_date_job_type",
        "migration.sql"
      )
    ),
    "requested-date migration exists"
  );
  assert(
    projectFile("worker/src/worker.ts").includes("processDeliveryRequestedDateJob") &&
      projectFile("worker/src/worker.ts").includes("ERP_UPDATE_DELIVERY_REQUESTED_DATE"),
    "worker dispatches requested-date jobs"
  );
  assert(
    projectFile("gateway/src/app/api/erp/jobs/delivery/requested-date/route.ts").includes(
      "ERP_UPDATE_DELIVERY_REQUESTED_DATE"
    ),
    "gateway route enqueues requested-date jobs"
  );

  console.log(
    JSON.stringify(
      {
        dryRun: dryRunResult.status,
        disabledGuard: disabledResult.status,
        enabledLiveWriteWithoutAllowlist: enabledNoAllowlistResult.status,
        allowlistMismatch: allowlistMismatchResult.status,
        allowAllLiveWrite: allowAllResult.status,
        missingTargetLine: missingLineResult.status,
        missingTargetLineId: missingLineIdResult.status,
        requestedOnNotExposed: missingRequestedOnResult.status,
        staleRequestedOn: staleResult.status,
        verificationFailed: verificationFailedResult.status,
        alreadyApplied: alreadyAppliedResult.status,
        salesOrderNotFound: noOrderResult.status,
        acumaticaPutCallsDuringValidation: 0,
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
