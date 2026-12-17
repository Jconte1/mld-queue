import { ServiceBusClient, ServiceBusReceivedMessage, ProcessErrorArgs } from "@azure/service-bus";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "../../prisma/generated/client";
import { prisma } from "./lib/prisma";
import { env } from "./lib/env";
import { log } from "./lib/logger";
import { jobRetryDecision } from "./lib/jobRetry";
import { jobFailureStatus } from "./lib/jobFailureStatus";
import { AcumaticaClient, isTransientError } from "./lib/acumaticaClient";
import { processDeliveryConfirmationAttributesJob } from "./lib/deliveryConfirmationAttributes";
import { processDeliveryRequestedDateJob } from "./lib/deliveryRequestedDate";
import { processCoordinatedContactConsent } from "./lib/contactConsentCoordinator";
import { processDeliveryPrepaymentHoldJob } from "./lib/deliveryPrepaymentHold";
import { processDeliveryTenDayConfirmationJob } from "./lib/deliveryTenDayConfirmation";
import { normalizeDeliveryOrderNote, processDeliveryOrderNoteJob } from "./lib/deliveryOrderNote";
import { processStockItemCleanupRunJob } from "./lib/stockItemCleanup";
import { processCreateStockItemJob } from "./lib/createStockItem";
import { OpportunityCreateUncertainError } from "./lib/createOpportunity";
import { processQueuedOpportunityCreate } from "./lib/opportunityCreateDispatch";
import { syncActiveVendors } from "./lib/vendorSync";
import { processCustomerStateCorrectionJob } from "./lib/customerStateCorrection";
import {
  assertSalesOrderContactBackfillQueue,
  processSalesOrderContactBackfillJob,
  SALES_ORDER_CONTACT_BACKFILL_STATUSES,
} from "./lib/salesOrderContactBackfill";
import { Semaphore, TokenBucket } from "./lib/throttle";
import type { JobMessage } from "./types";

const serviceBusClient = new ServiceBusClient(env.serviceBusConnectionString);
const receiver = serviceBusClient.createReceiver(env.queueName, { receiveMode: "peekLock" });
const sender = serviceBusClient.createSender(env.queueName);

const acumaticaClient = new AcumaticaClient();

const vendorSemaphore = new Semaphore(env.vendorMaxConcurrency);
const globalSemaphore = new Semaphore(env.globalMaxConcurrency);
const vendorBucket = new TokenBucket(env.vendorMaxRpm);
const globalBucket = new TokenBucket(env.globalMaxRpm);
const contactBackfillSemaphore = new Semaphore(1);
const MAX_STORED_ERROR_CHARS = 60000;

type EnrichedRequestError = Error & {
  status?: number;
  responseBody?: unknown;
  responseText?: string;
};

function toPrismaJsonValue(value: unknown): Prisma.InputJsonValue | Prisma.JsonNullValueInput {
  if (value === null || value === undefined) return Prisma.JsonNull;
  return value as Prisma.InputJsonValue;
}

async function markProcessing(jobId: string, jobType?: string) {
  const transition = await prisma.job.updateMany({
    where: { id: jobId, status: jobType === "CREATE_OPPORTUNITY" ? { notIn: ["resolved", "succeeded"] } : { not: "resolved" } },
    data: {
      status: "processing"
    }
  });
  if (transition.count === 1) return true;
  await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
  return false;
}

async function markSuccess(jobId: string, result: unknown) {
  await prisma.job.update({
    where: { id: jobId },
    data: {
      status: "succeeded",
      result: toPrismaJsonValue(result),
      error: null
    }
  });
}

async function markFailure(jobId: string, error: unknown, metadata: Record<string, unknown> = {}, jobType?: string) {
  const message = error instanceof Error ? error.message : String(error);
  const failureDetails: Record<string, unknown> = {
    error: message,
    ...metadata,
  };

  if (error instanceof Error) {
    const enriched = error as EnrichedRequestError;
    failureDetails.name = error.name;
    if (typeof enriched.status === "number") {
      failureDetails.status = enriched.status;
    }
    if ("responseBody" in enriched) {
      failureDetails.responseBody = enriched.responseBody ?? null;
    }
    if (typeof enriched.responseText === "string") {
      failureDetails.responseText = enriched.responseText;
    }
  }

  if (jobType === "CREATE_OPPORTUNITY") {
    await prisma.job.updateMany({
      where: { id: jobId, status: { notIn: ["succeeded", "resolved"] } },
      data: { status: jobFailureStatus(jobType, error), error: message.slice(0, MAX_STORED_ERROR_CHARS),
        result: toPrismaJsonValue(failureDetails) }
    });
    return;
  }
  await prisma.job.update({
    where: { id: jobId },
    data: {
      status: jobFailureStatus(jobType, error),
      error: message.slice(0, MAX_STORED_ERROR_CHARS),
      result: toPrismaJsonValue(failureDetails)
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function enqueueUpdateFollowUp(opportunityId: string): Promise<void> {
  const jobId = randomUUID();

  await prisma.job.create({
    data: {
      id: jobId,
      vendorId: "specbooks",
      type: "UPDATE_OPPORTUNITY",
      status: "queued",
      entityKey: opportunityId
    }
  });

  const body: JobMessage = {
    jobId,
    vendorId: "specbooks",
    type: "UPDATE_OPPORTUNITY",
    opportunityId,
    requestedAt: new Date().toISOString()
  };

  await sender.sendMessages({
    messageId: jobId,
    body,
    applicationProperties: {
      vendorId: "specbooks",
      type: "UPDATE_OPPORTUNITY"
    }
  });

  await prisma.opportunityUpdateBuffer.update({
    where: { opportunityId },
    data: { lastJobId: jobId }
  });

  log("info", "coalesced_update_followup_enqueued", {
    opportunityId,
    jobId
  });
}

function contactBackfillChildJobId(parentJobId: string, orderType: string, orderNumber: string): string {
  const digest = createHash("sha256")
    .update(`${parentJobId}:${orderType}:${orderNumber}`)
    .digest("hex")
    .slice(0, 32);
  return `contact-backfill-${digest}`;
}

async function enqueueSalesOrderContactBackfillChildren(
  parentJobId: string,
  payload: Record<string, unknown> | undefined
): Promise<Record<string, unknown>> {
  const apply = payload?.apply === true;
  const pageSize = Math.min(Math.max(Number(payload?.pageSize ?? 100), 1), 500);
  const maxPages = Math.min(Math.max(Number(payload?.maxPages ?? 1000), 1), 10000);
  const limitValue = Number(payload?.limit ?? 0);
  const limit = Number.isInteger(limitValue) && limitValue > 0 ? limitValue : null;
  const spacingValue = Number(payload?.spacingMs ?? 10_000);
  const spacingMs = Number.isFinite(spacingValue)
    ? Math.min(Math.max(Math.trunc(spacingValue), 1_000), 60_000)
    : 10_000;
  const orderType = String(payload?.orderType ?? "").trim().toUpperCase() || null;
  const orderNumber = String(payload?.orderNumber ?? "").trim().toUpperCase() || null;
  const orderTypes = Array.isArray(payload?.orderTypes)
    ? new Set((payload.orderTypes as unknown[]).map((value) => String(value).trim().toUpperCase()).filter(Boolean))
    : null;

  if ((orderType && !orderNumber) || (!orderType && orderNumber)) {
    throw new Error("orderType and orderNumber must be supplied together");
  }

  let keys = await acumaticaClient.fetchSalesOrderContactBackfillCandidateKeys({
    statuses: [...SALES_ORDER_CONTACT_BACKFILL_STATUSES],
    pageSize,
    maxPages,
    orderType,
    orderNumber,
  });
  if (orderTypes) keys = keys.filter((key) => orderTypes.has(key.orderType));
  if (limit !== null) keys = keys.slice(0, limit);

  const children = keys.map((key) => ({
    ...key,
    jobId: contactBackfillChildJobId(parentJobId, key.orderType, key.orderNumber),
  }));
  const existing = children.length
    ? await prisma.job.findMany({
        where: { id: { in: children.map((child) => child.jobId) } },
        select: { id: true },
      })
    : [];
  const existingIds = new Set(existing.map((job) => job.id));
  const pending = children.filter((child) => !existingIds.has(child.jobId));

  if (pending.length) {
    await prisma.job.createMany({
      data: pending.map((child) => ({
        id: child.jobId,
        vendorId: "specbooks",
        type: "ERP_BACKFILL_SALES_ORDER_CONTACT" as const,
        status: "queued" as const,
        entityKey: parentJobId,
        payload: toPrismaJsonValue({
          orderType: child.orderType,
          orderNumber: child.orderNumber,
          apply,
          parentJobId,
        }),
      })),
      skipDuplicates: true,
    });

    const scheduleBase = Date.now();
    for (let offset = 0; offset < pending.length; offset += 50) {
      const batch = pending.slice(offset, offset + 50);
      await sender.sendMessages(
        batch.map((child, batchIndex) => ({
          messageId: child.jobId,
          scheduledEnqueueTimeUtc: new Date(scheduleBase + (offset + batchIndex) * spacingMs),
          body: {
            jobId: child.jobId,
            vendorId: "specbooks" as const,
            type: "ERP_BACKFILL_SALES_ORDER_CONTACT" as const,
            payload: {
              orderType: child.orderType,
              orderNumber: child.orderNumber,
              apply,
              parentJobId,
            },
            requestedAt: new Date().toISOString(),
          } satisfies JobMessage,
          applicationProperties: {
            vendorId: "specbooks",
            type: "ERP_BACKFILL_SALES_ORDER_CONTACT",
          },
        }))
      );
    }
  }

  return {
    status: "children_enqueued",
    apply,
    discovered: keys.length,
    enqueued: pending.length,
    alreadyEnqueued: children.length - pending.length,
    spacingMs,
    estimatedCompletionMinutes: Math.ceil((pending.length * spacingMs) / 60_000),
    parentJobId,
  };
}

async function getLatestDebouncedPayload(opportunityId: string): Promise<{ payload: Record<string, unknown>; updatedAt: Date } | null> {
  let waitIterations = 0;
  let totalWaitMs = 0;
  while (true) {
    const row = await prisma.opportunityUpdateBuffer.findUnique({
      where: { opportunityId },
      select: { latestPayload: true, updatedAt: true, pending: true }
    });

    if (!row) {
      return null;
    }

    if (!row.pending) {
      return null;
    }

    const ageMs = Date.now() - row.updatedAt.getTime();
    if (ageMs >= env.updateCoalesceWindowMs) {
      if (waitIterations > 0) {
        log("info", "coalesced_update_debounce_wait_completed", {
          opportunityId,
          waitIterations,
          totalWaitMs
        });
      }
      return {
        payload: row.latestPayload as Record<string, unknown>,
        updatedAt: row.updatedAt
      };
    }

    const sleepMs = Math.max(env.updateCoalesceWindowMs - ageMs, 25);
    waitIterations += 1;
    totalWaitMs += sleepMs;
    await sleep(sleepMs);
  }
}

async function processCoalescedOpportunityUpdate(
  opportunityId: string,
  fallbackPayload?: Record<string, unknown>
): Promise<unknown> {
  const latest = await getLatestDebouncedPayload(opportunityId);

  if (!latest) {
    if (!fallbackPayload) {
      throw new Error(`No buffered payload found for opportunityId=${opportunityId}`);
    }
    return acumaticaClient.updateOpportunity(opportunityId, fallbackPayload);
  }

  const { payload, updatedAt } = latest;
  log("info", "coalesced_update_processing", {
    opportunityId,
    updatedAt: updatedAt.toISOString()
  });
  const result = await acumaticaClient.updateOpportunity(opportunityId, payload);

  const settled = await prisma.opportunityUpdateBuffer.updateMany({
    where: {
      opportunityId,
      pending: true,
      updatedAt
    },
    data: {
      pending: false
    }
  });

  if (settled.count === 0) {
    log("warn", "coalesced_update_superseded_requeue", {
      opportunityId
    });
    await enqueueUpdateFollowUp(opportunityId);
  }

  return result;
}

async function processJob(message: JobMessage): Promise<unknown> {
  switch (message.type) {
    case "ERP_CORRECT_CUSTOMER_STATE":
      return processCustomerStateCorrectionJob(message.payload, acumaticaClient);
    case "GET_CUSTOMER":
      if (!message.customerId) throw new Error("customerId is required");
      return acumaticaClient.getCustomer(message.customerId);

    case "GET_OPPORTUNITY":
      if (!message.opportunityId) throw new Error("opportunityId is required");
      return acumaticaClient.getOpportunity(message.opportunityId);

    case "GET_CONTACT": {
      const contactId = String(message.payload?.contactId || "").trim();
      if (!contactId) throw new Error("contactId is required");
      return acumaticaClient.getContact(contactId);
    }

    case "GET_STOCK_ITEM": {
      const inventoryIds = Array.isArray(message.payload?.inventoryIds)
        ? (message.payload?.inventoryIds as unknown[])
            .map((v) => String(v || "").trim().toUpperCase())
            .filter(Boolean)
        : [String(message.payload?.inventoryId || "").trim().toUpperCase()].filter(Boolean);
      if (!inventoryIds.length) throw new Error("inventoryId is required");
      if (inventoryIds.length > env.stockItemMaxBatchSize) {
        throw new Error(
          `Too many inventoryIds for GET_STOCK_ITEM (${inventoryIds.length}; max ${env.stockItemMaxBatchSize})`
        );
      }
      return acumaticaClient.getStockItems(inventoryIds);
    }

    case "GET_ITEM_CLASS": {
      const itemClassId = String(message.payload?.itemClassId || "").trim();
      if (!itemClassId) {
        return acumaticaClient.getItemClasses();
      }
      return acumaticaClient.getItemClass(itemClassId);
    }

    case "CREATE_OPPORTUNITY":
      if (!message.payload) throw new Error("payload is required");
      return processQueuedOpportunityCreate(message.payload, acumaticaClient, prisma, message.jobId, message.vendorId);

    case "CREATE_STOCK_ITEM":
      if (!message.payload) throw new Error("payload is required");
      return processCreateStockItemJob(message.payload, acumaticaClient, {
        jobId: message.jobId,
      });

    case "UPDATE_OPPORTUNITY":
      if (!message.opportunityId) throw new Error("opportunityId is required");
      return processCoalescedOpportunityUpdate(message.opportunityId, message.payload);

    case "ERP_GET_ORDER_HEADER": {
      const orderNbr = String(message.payload?.orderNbr || "").trim().toUpperCase();
      if (!orderNbr) throw new Error("orderNbr is required");
      const row = await acumaticaClient.fetchOrderHeaderByOrderNbr(orderNbr);
      return { found: Boolean(row), row };
    }

    case "ERP_GET_PAYMENT_INFO": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const orderNbrs = Array.isArray(message.payload?.orderNbrs)
        ? (message.payload?.orderNbrs as unknown[])
            .map((v) => String(v || "").trim().toUpperCase())
            .filter(Boolean)
        : [];
      if (!baid) throw new Error("baid is required");
      return { rows: await acumaticaClient.fetchPaymentInfoRows(baid, orderNbrs) };
    }

    case "ERP_GET_INVENTORY_DETAILS": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const orderNbrs = Array.isArray(message.payload?.orderNbrs)
        ? (message.payload?.orderNbrs as unknown[])
            .map((v) => String(v || "").trim().toUpperCase())
            .filter(Boolean)
        : [];
      if (!baid) throw new Error("baid is required");
      return { rows: await acumaticaClient.fetchInventoryDetailsRows(baid, orderNbrs) };
    }

    case "ERP_GET_ORDER_SUMMARIES": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const pageSize = Number(message.payload?.pageSize ?? 250);
      const maxPages = Number(message.payload?.maxPages ?? 50);
      const useOrderBy = Boolean(message.payload?.useOrderBy);
      if (!baid) throw new Error("baid is required");
      return { rows: await acumaticaClient.fetchOrderSummariesRows(baid, pageSize, maxPages, useOrderBy) };
    }

    case "ERP_GET_ORDER_SUMMARIES_DELTA": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const since = String(message.payload?.since || "").trim();
      const pageSize = Number(message.payload?.pageSize ?? 250);
      const maxPages = Number(message.payload?.maxPages ?? 50);
      const useOrderBy = Boolean(message.payload?.useOrderBy);
      if (!baid || !since) throw new Error("baid and since are required");
      return { rows: await acumaticaClient.fetchOrderSummariesDeltaRows(baid, since, pageSize, maxPages, useOrderBy) };
    }

    case "ERP_GET_ADDRESS_CONTACT": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const orderNbrs = Array.isArray(message.payload?.orderNbrs)
        ? (message.payload?.orderNbrs as unknown[])
            .map((v) => String(v || "").trim().toUpperCase())
            .filter(Boolean)
        : [];
      const cutoffLiteral = message.payload?.cutoffLiteral ? String(message.payload.cutoffLiteral) : null;
      const useOrderBy = Boolean(message.payload?.useOrderBy);
      const pageSize = Number(message.payload?.pageSize ?? 500);
      if (!baid) throw new Error("baid is required");
      return { rows: await acumaticaClient.fetchAddressContactRows(baid, orderNbrs, cutoffLiteral, useOrderBy, pageSize) };
    }

    case "ERP_GET_ORDER_LAST_MODIFIED": {
      const baid = String(message.payload?.baid || "").trim().toUpperCase();
      const orderNbr = String(message.payload?.orderNbr || "").trim().toUpperCase();
      if (!baid || !orderNbr) throw new Error("baid and orderNbr are required");
      const lastModified = await acumaticaClient.fetchOrderLastModifiedRaw(baid, orderNbr);
      return { lastModified };
    }

    case "ERP_GET_ORDER_READY_REPORT": {
      return { rows: await acumaticaClient.fetchOrderReadyReportRows() };
    }

    case "ERP_GET_CLOSEOUT_INVENTORY_REPORT": {
      return { rows: await acumaticaClient.fetchCloseoutInventoryReportRows() };
    }

    case "ERP_GET_THANK_YOU_REPORT": {
      return { rows: await acumaticaClient.fetchThankYouReportRows() };
    }

    case "ERP_FIND_DELIVERY_SALES_ORDERS_BY_LINE_REQUESTED_ON": {
      const requestedOn = String(message.payload?.requestedOn || "").trim();
      if (!requestedOn) throw new Error("requestedOn is required");
      return {
        rows: await acumaticaClient.fetchDeliverySalesOrdersByLineRequestedOn({
          requestedOn,
          excludedOrderTypes: message.payload?.excludedOrderTypes,
          allowedShipVia: message.payload?.allowedShipVia,
          allowedStatuses: message.payload?.allowedStatuses,
        }),
      };
    }

    case "ERP_GET_DELIVERY_SALES_ORDER_FULL": {
      const orderNbr = String(message.payload?.orderNbr || "").trim().toUpperCase();
      const orderType = String(message.payload?.orderType || "").trim().toUpperCase();
      if (!orderNbr) throw new Error("orderNbr is required");
      return {
        rows: await acumaticaClient.fetchDeliverySalesOrderFull(orderNbr, orderType || null),
      };
    }

    case "ERP_COUNT_OPEN_SALES_ORDERS_WITH_CONTACT": {
      return acumaticaClient.countOpenSalesOrdersWithContact(message.payload);
    }

    case "ERP_GET_DELIVERY_CONTACT": {
      const contactId = String(message.payload?.contactId || "").trim();
      if (!contactId) throw new Error("contactId is required");
      return {
        rows: await acumaticaClient.fetchDeliveryContactByContactId(contactId),
      };
    }

    case "ERP_UPDATE_DELIVERY_CONFIRMATION_ATTRIBUTES": {
      return processDeliveryConfirmationAttributesJob(message.payload, acumaticaClient);
    }

    case "ERP_APPEND_DELIVERY_ORDER_NOTE": {
      const payload = normalizeDeliveryOrderNote(message.payload);
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`delivery-note:${payload.orderType}:${payload.orderNumber}`}, 0))::text`;
        return processDeliveryOrderNoteJob(message.payload, acumaticaClient);
      }, { maxWait: 10000, timeout: 120000 });
    }

    case "ERP_UPDATE_DELIVERY_REQUESTED_DATE": {
      return processDeliveryRequestedDateJob(message.payload, acumaticaClient);
    }

    case "ERP_UPDATE_DELIVERY_CONTACT_OPT_IN_ATTRIBUTES": {
      return processCoordinatedContactConsent(message.jobId, acumaticaClient);
    }

    case "ERP_UPDATE_DELIVERY_PREPAYMENT_HOLD": {
      return processDeliveryPrepaymentHoldJob(message.payload, acumaticaClient);
    }

    case "ERP_UPDATE_DELIVERY_TEN_DAY_CONFIRMATION": {
      return processDeliveryTenDayConfirmationJob(message.payload, acumaticaClient);
    }

    case "ERP_MARK_THANK_YOU_SENT": {
      const orderNbr = String(message.payload?.orderNbr || "").trim().toUpperCase();
      const orderTypeRaw = String(message.payload?.orderType || "").trim().toUpperCase();
      const orderType = orderTypeRaw || null;
      if (!orderNbr) throw new Error("orderNbr is required");
      const result = await acumaticaClient.markThankYouSent(orderNbr, orderType);
      return { ok: true, orderNbr, orderType, result };
    }

    case "ERP_VERIFY_CUSTOMER": {
      const customerId = String(message.payload?.customerId || "").trim().toUpperCase();
      const zip5 = String(message.payload?.zip5 || "").replace(/\D/g, "").slice(0, 5);
      if (!customerId || zip5.length !== 5) throw new Error("customerId and zip5 are required");
      const diagnostics = await acumaticaClient.verifyCustomerByZipWithDiagnostics(customerId, zip5);
      return { ok: true, matched: diagnostics.matched, comparedZip5: zip5, candidateZip5: diagnostics.candidateZip5 };
    }

    case "ERP_PUT_SALES_INVOICE": {
      const payload = message.payload?.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== "object") {
        throw new Error("payload is required");
      }
      return acumaticaClient.putSalesInvoice(payload);
    }

    case "ERP_PUT_CUSTOMER_LOCATION": {
      const payload = message.payload?.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== "object") {
        throw new Error("payload is required");
      }
      return acumaticaClient.putCustomerLocation(payload);
    }

    case "ERP_STOCK_ITEM_CLEANUP_RUN": {
      return processStockItemCleanupRunJob(message.payload, acumaticaClient);
    }

    case "ERP_BACKFILL_SALES_ORDER_CONTACTS_RUN": {
      assertSalesOrderContactBackfillQueue(env.queueName);
      return enqueueSalesOrderContactBackfillChildren(message.jobId, message.payload);
    }

    case "ERP_BACKFILL_SALES_ORDER_CONTACT": {
      assertSalesOrderContactBackfillQueue(env.queueName);
      await contactBackfillSemaphore.acquire();
      try {
        const job = await prisma.job.findUniqueOrThrow({ where: { id: message.jobId } });
        const payload = (job.payload ?? {}) as Record<string, unknown>;
        return await processSalesOrderContactBackfillJob(payload, acumaticaClient, {
          started: payload.contactCreationStarted === true,
          contactId: typeof payload.createdContactId === "string" ? payload.createdContactId : null,
          saveStarted: async (contactPayload) => {
            payload.contactCreationStarted = true;
            payload.contactCreationPayload = contactPayload;
            await prisma.job.update({ where: { id: message.jobId }, data: { payload: toPrismaJsonValue(payload) } });
          },
          saveContactId: async (contactId) => {
            payload.createdContactId = contactId;
            await prisma.job.update({ where: { id: message.jobId }, data: { payload: toPrismaJsonValue(payload) } });
          },
        });
      } finally {
        await sleep(Math.max(0, Number(process.env.CONTACT_BACKFILL_DELAY_MS ?? 750)));
        contactBackfillSemaphore.release();
      }
    }

    case "ERP_SYNC_ACTIVE_VENDORS":
      return syncActiveVendors(acumaticaClient);

    default:
      throw new Error(`Unsupported job type: ${(message as { type?: string }).type ?? "unknown"}`);
  }
}

async function handleMessage(received: ServiceBusReceivedMessage): Promise<void> {
  const startedAt = Date.now();
  const message = received.body as JobMessage;

  if (!message?.jobId || !message?.type || !message?.vendorId) {
    throw new Error("Invalid queue message shape");
  }

  log("info", "job_received", {
    jobId: message.jobId,
    type: message.type,
    vendorId: message.vendorId,
    deliveryCount: received.deliveryCount ?? null
  });

  if (!(await markProcessing(message.jobId, message.type))) {
    await receiver.completeMessage(received);
    log("info", "job_skipped_resolved", {
      jobId: message.jobId,
      type: message.type,
      vendorId: message.vendorId,
    });
    return;
  }

  const globalSemaphoreWaitStart = Date.now();
  await globalSemaphore.acquire();
  const globalSemaphoreWaitMs = Date.now() - globalSemaphoreWaitStart;

  const vendorSemaphoreWaitStart = Date.now();
  await vendorSemaphore.acquire();
  const vendorSemaphoreWaitMs = Date.now() - vendorSemaphoreWaitStart;

  try {
    const globalBucketWaitStart = Date.now();
    await globalBucket.take();
    const globalBucketWaitMs = Date.now() - globalBucketWaitStart;

    const vendorBucketWaitStart = Date.now();
    await vendorBucket.take();
    const vendorBucketWaitMs = Date.now() - vendorBucketWaitStart;

    if (
      globalSemaphoreWaitMs > 250 ||
      vendorSemaphoreWaitMs > 250 ||
      globalBucketWaitMs > 250 ||
      vendorBucketWaitMs > 250
    ) {
      log("warn", "throttle_wait_observed", {
        jobId: message.jobId,
        type: message.type,
        globalSemaphoreWaitMs,
        vendorSemaphoreWaitMs,
        globalBucketWaitMs,
        vendorBucketWaitMs,
        limits: {
          globalMaxConcurrency: env.globalMaxConcurrency,
          vendorMaxConcurrency: env.vendorMaxConcurrency,
          globalMaxRpm: env.globalMaxRpm,
          vendorMaxRpm: env.vendorMaxRpm
        }
      });
    }

    const result = await processJob(message);
    await markSuccess(message.jobId, result);
    await receiver.completeMessage(received);

    const verifySummary =
      message.type === "ERP_VERIFY_CUSTOMER"
        ? {
            matched: (result as { matched?: unknown } | null)?.matched ?? null,
            comparedZip5: (result as { comparedZip5?: unknown } | null)?.comparedZip5 ?? null,
            candidateZip5: (result as { candidateZip5?: unknown } | null)?.candidateZip5 ?? null,
          }
        : undefined;

    log("info", "job_succeeded", {
      jobId: message.jobId,
      vendorId: message.vendorId,
      type: message.type,
      durationMs: Date.now() - startedAt,
      outcome: "succeeded",
      ...(verifySummary ? { verifySummary } : {})
    });
  } catch (error) {
    if (message.type === "CREATE_OPPORTUNITY") {
      const saved = await prisma.job.findUnique({ where: { id: message.jobId }, select: { status: true } });
      if (saved && ["succeeded", "resolved"].includes(saved.status)) {
        await receiver.completeMessage(received);
        log("warn", "opportunity_terminal_result_preserved", { jobId: message.jobId });
        return;
      }
    }
    const transient = !(error instanceof OpportunityCreateUncertainError) && isTransientError(error);
    const retryDecision = jobRetryDecision(transient, message.type,
      received.deliveryCount ?? 0, env.maxJobAttempts);
    const allowRetry = retryDecision.retry;
    const errorMessage = error instanceof Error ? error.message : String(error);

    if (allowRetry) {
      log("warn", "job_retry_scheduled", {
        jobId: message.jobId,
        type: message.type,
        deliveryCount: received.deliveryCount ?? null,
        error: errorMessage
      });
      await prisma.job.update({
        where: { id: message.jobId },
        data: {
          status: "queued",
          error: errorMessage.slice(0, MAX_STORED_ERROR_CHARS)
        }
      });
      await receiver.abandonMessage(received);
    } else {
      await markFailure(message.jobId, error, {
        attempt: retryDecision.attempt,
        maxAttempts: env.maxJobAttempts,
        retriesExhausted: retryDecision.exhausted,
      }, message.type);

      if (message.type === "UPDATE_OPPORTUNITY" && message.opportunityId) {
        await prisma.opportunityUpdateBuffer.updateMany({
          where: { opportunityId: message.opportunityId },
          data: { pending: false }
        });
      }

      if (retryDecision.exhausted) {
        await receiver.deadLetterMessage(received, {
          deadLetterReason: "JobRetriesExhausted",
          deadLetterErrorDescription: errorMessage.slice(0, 1024),
        });
      } else {
        await receiver.completeMessage(received);
      }
    }

    log("error", "job_failed", {
      jobId: message.jobId,
      vendorId: message.vendorId,
      type: message.type,
      durationMs: Date.now() - startedAt,
      outcome: "failed",
      retryable: allowRetry,
      attempt: retryDecision.attempt,
      retriesExhausted: retryDecision.exhausted,
      error: errorMessage
    });
  } finally {
    vendorSemaphore.release();
    globalSemaphore.release();
  }
}

function handleError(args: ProcessErrorArgs): void {
  log("error", "service_bus_processor_error", {
    error: args.error.message,
    entityPath: args.entityPath,
    namespace: args.fullyQualifiedNamespace
  });
}

export async function startWorker(): Promise<void> {
  receiver.subscribe(
    {
      processMessage: handleMessage,
      processError: async (args) => handleError(args)
    },
    {
      autoCompleteMessages: false,
      maxConcurrentCalls: env.globalMaxConcurrency
    }
  );

  log("info", "worker_started", {
    queue: env.queueName,
    maxJobAttempts: env.maxJobAttempts,
    vendorMaxConcurrency: env.vendorMaxConcurrency,
    vendorMaxRpm: env.vendorMaxRpm,
    globalMaxConcurrency: env.globalMaxConcurrency,
    globalMaxRpm: env.globalMaxRpm,
    updateCoalesceWindowMs: env.updateCoalesceWindowMs
  });
}
