import { log } from "./logger";

type Row = Record<string, unknown>;
export type OpportunityWriter = {
  findOpportunityCreateCandidates(payload: Row): Promise<Row[]>;
  createOpportunity(payload: Row): Promise<unknown>;
};
const value = (row: Row, key: string) => (row[key] as { value?: unknown } | undefined)?.value;

function matches(expected: unknown, actual: unknown, field = ""): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const remaining = [...actual];
    for (const item of expected) {
      const index = remaining.findIndex(row => matches(item, row));
      if (index < 0) return false;
      remaining.splice(index, 1);
    }
    return true;
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return Object.keys(expected).length === 0;
    return Object.entries(expected).every(([key, child]) => matches(child, (actual as Row)[key], key === "value" ? field : key));
  }
  if (["Qty", "Quantity", "UnitPrice", "Amount"].includes(field)) {
    const numeric = (x: unknown) => typeof x === "number" && Number.isFinite(x) ||
      typeof x === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(x.trim()) && Number.isFinite(Number(x));
    return numeric(expected) && numeric(actual) && Number(expected) === Number(actual);
  }
  if (field === "Subject" && typeof expected === "string" && typeof actual === "string") {
    return expected.trim() === actual.trim();
  }
  return expected === actual;
}

export type OpportunityCreateContext = { earliestSubmissionAt: Date };

function isDistinctHistoricalQuote(payload: Row, row: Row, context?: OpportunityCreateContext): boolean {
  const modified = value(row, "LastModifiedDateTime");
  if (!context || typeof modified !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(modified)) return false;
  const modifiedAt = Date.parse(modified);
  return Number.isFinite(modifiedAt) && modifiedAt < context.earliestSubmissionAt.getTime() &&
    typeof row.id === "string" && Boolean(value(row, "OpportunityID")) &&
    Array.isArray(payload.Products) && payload.Products.length > 0 &&
    Array.isArray(row.Products) && row.Products.length > 0 && !matches(payload.Products, row.Products);
}

export function opportunityMatchesPayload(payload: Row, row: Row): boolean {
  const id = value(row, "OpportunityID");
  return typeof row.id === "string" && Boolean(row.id) && typeof id === "string" && Boolean(id.trim()) &&
    id !== "<NEW>" && matches(payload, row);
}

export class OpportunityCreateUncertainError extends Error {
  readonly responseBody: Row;
  constructor(jobId: string | undefined, candidates: Row[], cause: unknown) {
    super("Opportunity creation outcome requires reconciliation; do not resubmit or replay the PUT");
    this.name = "OpportunityCreateUncertainError";
    this.responseBody = { operation: "CREATE_OPPORTUNITY", jobId, automaticReplayAuthorized: false,
      candidateOpportunityIds: candidates.map(row => value(row, "OpportunityID")),
      cause: cause instanceof Error ? cause.message : String(cause),
      request: (cause as { responseBody?: unknown } | null)?.responseBody ?? null };
  }
}

export async function processSafeOpportunityCreate(
  payload: Row, writer: OpportunityWriter, jobId?: string, mayHaveWritten: () => boolean = () => true,
  context?: OpportunityCreateContext
): Promise<unknown> {
  const searchable = typeof value(payload, "Subject") === "string" && typeof value(payload, "BusinessAccount") === "string";
  const before = searchable ? await writer.findOpportunityCreateCandidates(payload) : [];
  const existing = before.filter(row => opportunityMatchesPayload(payload, row));
  if (existing.length > 1) throw new OpportunityCreateUncertainError(jobId, existing, "Multiple complete matching opportunities already exist");
  if (existing.length === 1) {
    log("info", "opportunity_create_existing_verified", { jobId, opportunityId: value(existing[0], "OpportunityID") });
    return existing[0];
  }
  const uncertain = before.filter(row => !isDistinctHistoricalQuote(payload, row, context));
  if (uncertain.length) {
    throw new OpportunityCreateUncertainError(jobId, uncertain,
      "An existing customer/project record cannot be verified as either a complete match or a distinct historical quote");
  }
  if (before.length) {
    log("info", "opportunity_create_historical_quotes_excluded", { jobId,
      candidateOpportunityIds: before.map(row => value(row, "OpportunityID")),
      earliestSubmissionAt: context!.earliestSubmissionAt.toISOString() });
  }
  const baselineIds = new Set(before.map(row => row.id));
  try {
    const result = await writer.createOpportunity(payload);
    if (!result || typeof result !== "object" || Array.isArray(result) ||
        typeof value(result as Row, "OpportunityID") !== "string" || !String(value(result as Row, "OpportunityID")).trim() ||
        value(result as Row, "OpportunityID") === "<NEW>") {
      throw new Error("Create returned no confirmed OpportunityID");
    }
    return result;
  } catch (error) {
    if (!mayHaveWritten()) throw error;
    const status = (error as { status?: number })?.status;
    if (status && status >= 400 && status < 500 && ![408, 429].includes(status)) throw error;
    let candidates: Row[] = [];
    try {
      // This is a read, never a second PUT. An absent result is not proof of failed creation.
      candidates = searchable ? await writer.findOpportunityCreateCandidates(payload) : [];
      const newlyCreated = candidates.filter(row => !baselineIds.has(row.id) && opportunityMatchesPayload(payload, row));
      if (newlyCreated.length === 1 && candidates.filter(row => opportunityMatchesPayload(payload, row)).length === 1) {
        log("info", "opportunity_create_timeout_recovered", { jobId, opportunityId: value(newlyCreated[0], "OpportunityID") });
        return newlyCreated[0];
      }
    } catch (readError) {
      log("warn", "opportunity_create_reconciliation_read_failed", { jobId,
        errorName: readError instanceof Error ? readError.name : "UnknownError" });
    }
    throw new OpportunityCreateUncertainError(jobId, candidates, error);
  }
}
