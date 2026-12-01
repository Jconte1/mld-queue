import { Client } from "pg";
import { normalizeDeliveryContactOptInAttributesPayload, processDeliveryContactOptInAttributesJob,
  type DeliveryContactOptInAttributesAcumaticaClient } from "./deliveryContactOptInAttributes";
import { smsConsentOptOutPhones, smsConsentIsCurrent, smsConsentLockKey, type SmsConsentRevision } from "./smsConsentRevision";

export async function processCoordinatedContactConsent(
  jobId: string,
  acumaticaClient: DeliveryContactOptInAttributesAcumaticaClient
) {
  // A dedicated session lock has no transaction TTL that could expire during an ERP request.
  const url = new URL(process.env.DATABASE_URL!);
  for (const key of ["schema", "connection_limit", "pool_timeout", "pgbouncer"]) url.searchParams.delete(key);
  const db = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 10000 });
  let lockKey: string | undefined;
  let locked = false;
  try {
    await db.connect();
    await db.query("SET statement_timeout = '15s'");
    await db.query("SET lock_timeout = '10s'");
    const job = await db.query('SELECT payload FROM jobs WHERE id = $1 AND type = $2',
      [jobId, "ERP_UPDATE_DELIVERY_CONTACT_OPT_IN_ATTRIBUTES"]);
    if (job.rows.length !== 1) throw new Error("Contact consent job missing");
    const payload = normalizeDeliveryContactOptInAttributesPayload(job.rows[0].payload);
    lockKey = smsConsentLockKey(payload.contactId);
    await db.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
    locked = true;
    const row = await db.query('SELECT state FROM contact_sms_consent_states WHERE "contactId" = $1', [payload.contactId]);
    return await processLockedContactConsent(payload, row.rows[0]?.state ?? null, acumaticaClient);
  } finally {
    try {
      if (locked) await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
    } finally {
      await db.end();
    }
  }
}

export async function processLockedContactConsent(
  payload: Record<string, unknown>, state: SmsConsentRevision | null,
  client: DeliveryContactOptInAttributesAcumaticaClient,
  envSource: Record<string, string | undefined> = process.env
) {
  payload = { ...normalizeDeliveryContactOptInAttributesPayload(payload) };
  if (!smsConsentIsCurrent(payload, state)) {
    if (payload.emailOptIn === false || payload.phoneCallOptIn === false) {
      const remaining = { ...payload };
      delete remaining.smsOptIn;
      delete remaining.smsConsent;
      delete remaining.smsRevision;
      const result = await processDeliveryContactOptInAttributesJob(remaining, client, envSource, true);
      return { ...result, smsSuperseded: true, supersededSmsRevision: payload.smsRevision ?? null,
        currentRevision: state?.revision ?? null };
    }
    return { status: "superseded", reason: "sms_consent_revision_superseded", wouldWrite: false,
      contactId: payload.contactId, smsConsent: payload.smsConsent ?? null,
      smsRevision: payload.smsRevision ?? null, currentRevision: state?.revision ?? null,
      verification: { verified: false, stateReadSkipped: true, revisionMatched: false, erpVerified: false } };
  }
  const result = await processDeliveryContactOptInAttributesJob(payload, client, envSource, true,
    payload.smsConsent && state ? smsConsentOptOutPhones(state) : undefined);
  if (result.blockingPhones.length === 0) return result;
  return { ...result, status: ["written", "already_false"].includes(result.status) ? "refused" : result.status,
    reason: ["written", "already_false"].includes(result.status) ? "sms_contact_has_opted_out_phone" : result.reason,
    effectiveStatus: result.status, requestedSmsOptIn: true, effectiveSmsOptIn: false };
}
