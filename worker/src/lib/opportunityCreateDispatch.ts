import type { PrismaClient } from "../../../prisma/generated/client";
import { processSafeOpportunityCreate, type OpportunityWriter } from "./createOpportunity";

// Scope this reservation to opportunity creation; it uses the existing idempotency table.
export async function processQueuedOpportunityCreate(
  payload: Record<string, unknown>, writer: OpportunityWriter, client: PrismaClient, jobId: string, vendorId: string
): Promise<unknown> {
  const subject = (payload.Subject as { value?: unknown } | undefined)?.value;
  const account = (payload.BusinessAccount as { value?: unknown } | undefined)?.value;
  let context: { earliestSubmissionAt: Date } | undefined;
  if (typeof subject === "string" && typeof account === "string") {
    // Include older failures and changed payloads for this project, not only this job.
    const rows = await client.$queryRaw<{ earliest: Date | null }[]>`
      SELECT MIN("createdAt") AS earliest FROM jobs
      WHERE "vendorId" = ${vendorId} AND type::text = 'CREATE_OPPORTUNITY'
        AND btrim(payload->'Subject'->>'value') = ${subject.trim()}
        AND payload->'BusinessAccount'->>'value' = ${account}`;
    if (rows[0]?.earliest instanceof Date) context = { earliestSubmissionAt: rows[0].earliest };
  }
  let possibleWrite = false;
  return processSafeOpportunityCreate(payload, {
    findOpportunityCreateCandidates: input => writer.findOpportunityCreateCandidates(input),
    createOpportunity: async input => {
      try {
        await client.idempotencyKey.create({ data: {
          vendorId, key: `opportunity-dispatch:v1:${jobId}`, jobId
        } });
      } catch (error) {
        if ((error as { code?: string })?.code !== "P2002") throw error;
        possibleWrite = true;
        throw new Error("A previous opportunity dispatch may have reached ERP; another PUT is prohibited");
      }
      // Keep the reservation even after a timeout, validation failure, crash, or lost acknowledgement.
      possibleWrite = true;
      return writer.createOpportunity(input);
    }
  }, jobId, () => possibleWrite, context);
}
