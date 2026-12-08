import type { PrismaClient } from "../../../prisma/generated/client";
import { processSafeOpportunityCreate, type OpportunityWriter } from "./createOpportunity";

// Scope this reservation to opportunity creation; it uses the existing idempotency table.
export async function processQueuedOpportunityCreate(
  payload: Record<string, unknown>, writer: OpportunityWriter, client: PrismaClient, jobId: string, vendorId: string
): Promise<unknown> {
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
  }, jobId, () => possibleWrite);
}
