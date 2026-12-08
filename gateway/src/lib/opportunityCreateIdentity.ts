import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Prisma, PrismaClient } from "../../../prisma/generated/client";

export class OpportunityCreateConflictError extends Error {}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, child]) => [key, canonical(child)]));
  }
  return value;
}

export function opportunityCreateKey(payload: Record<string, unknown>): string {
  return `opportunity-create:v1:${createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex")}`;
}

// The key is deliberately durable: elapsed time does not prove an ERP write failed.
export async function claimOpportunityCreate(
  client: PrismaClient, payload: Record<string, unknown>, suppliedKey?: string | null
): Promise<{ jobId: string; reused: boolean }> {
  const automaticKey = opportunityCreateKey(payload);
  if (suppliedKey?.startsWith("opportunity-create:") || suppliedKey?.startsWith("opportunity-dispatch:")) {
    throw new OpportunityCreateConflictError("Idempotency key uses a reserved namespace");
  }
  const keys = [...new Set([automaticKey, ...(suppliedKey ? [suppliedKey] : [])])].sort();
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.$transaction(async tx => {
        // Lock every alias in a stable order, including shared caller keys across different payloads.
        for (const key of keys) {
          const digest = createHash("sha256").update(`specbooks:${key}`).digest("hex");
          const lock = BigInt.asIntN(64, BigInt(`0x${digest.slice(0, 16)}`));
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(${lock})::text`;
        }
        const bound = await tx.idempotencyKey.findMany({
          where: { vendorId: "specbooks", key: { in: keys } },
          select: { key: true, jobId: true, job: { select: { type: true, payload: true } } }
        });
        for (const row of bound) {
          if (row.job.type !== "CREATE_OPPORTUNITY" || !isDeepStrictEqual(row.job.payload, payload)) {
            throw new OpportunityCreateConflictError("Idempotency key is already bound to a different request");
          }
        }
        if (new Set(bound.map(row => row.jobId)).size > 1) {
          throw new OpportunityCreateConflictError("Multiple existing jobs require reconciliation; no new creation allowed");
        }
        // Protect historical submissions too, including pre-deployment timeout failures.
        const legacy = bound.length ? null : await tx.job.findFirst({
          where: { vendorId: "specbooks", type: "CREATE_OPPORTUNITY",
            payload: { equals: payload as Prisma.InputJsonValue } },
          orderBy: { createdAt: "asc" }, select: { id: true }
        });
        const existingId = bound[0]?.jobId ?? legacy?.id;
        const jobId = existingId ?? randomUUID();
        if (!existingId) {
          await tx.job.create({ data: { id: jobId, vendorId: "specbooks", type: "CREATE_OPPORTUNITY",
            status: "queued", payload: payload as Prisma.InputJsonValue }, select: { id: true } });
        }
        for (const key of keys.filter(key => !bound.some(row => row.key === key))) {
          await tx.idempotencyKey.create({ data: { vendorId: "specbooks", key, jobId } });
        }
        return { jobId, reused: Boolean(existingId) };
      });
    } catch (error) {
      if (attempt === 0 && (error as { code?: string })?.code === "P2002") continue;
      throw error;
    }
  }
}
