import { NextResponse } from "next/server";
import { withSpecbooksRequest, traceStage, tracePayload, traceRequestError } from "@/lib/specbooksRequestTrace";
import { assertSpecbooksApiKey } from "@/lib/auth";
import { env } from "@/lib/env";
import { assertRouteWithinRateLimit } from "@/lib/rateLimit";
import { enqueueSafeOpportunityCreate } from "@/lib/jobs";
import { OpportunityCreateConflictError } from "@/lib/opportunityCreateIdentity";
import {
  createOpportunitySchema,
  parseJsonBodyWithLimit,
  parseJsonObjectBodyWithLimit,
} from "@/lib/validation";

async function createOpportunity(req: Request) {
  try {
    assertSpecbooksApiKey(req);

    const idempotencyKey = req.headers.get("Idempotency-Key")?.trim() || null;

    traceStage("validation");
    const { parsed } = env.specbooksOpportunityPassthrough
      ? await parseJsonObjectBodyWithLimit(req, { requireNonEmpty: true })
      : await parseJsonBodyWithLimit(req, createOpportunitySchema);

    tracePayload(parsed);
    traceStage("rate_limit");
    await assertRouteWithinRateLimit("specbooks", "CREATE_OPPORTUNITY");
    traceStage("enqueue");

    const { jobId } = await enqueueSafeOpportunityCreate(parsed as Record<string, unknown>, idempotencyKey);

    return NextResponse.json({ jobId }, { status: 202 });
  } catch (error) {
    traceRequestError(error);
    if (error instanceof OpportunityCreateConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof Response) {
      return error;
    }
    return NextResponse.json({ error: "Failed to enqueue job" }, { status: 500 });
  }
}

export const POST = withSpecbooksRequest("CREATE_OPPORTUNITY", createOpportunity);
