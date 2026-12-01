import { createHash } from "node:crypto";

export type SmsConsentEvent = {
  eventId: string;
  actionId: string;
  phone: string;
  occurredAt: string;
  optIn?: boolean;
};
export type SmsConsentRevision = {
  revision: number;
  current: SmsConsentEvent & { optIn: boolean };
  phones: Record<string, SmsConsentEvent & { optIn: boolean }>;
};

export const smsConsentLockKey = (contactId: string) => `delivery-contact-consent:${contactId}`;
export const smsConsentActionJobId = (contactId: string, actionId: string) =>
  `sms-consent-action:${createHash("sha256").update(JSON.stringify([contactId, actionId])).digest("hex")}`;

export function normalizeConsentPhone(value: string): string | null {
  const digits = value.replace(/[^0-9]/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return value.startsWith("+") && /^[1-9]\d{6,14}$/.test(digits) ? `+${digits}` : null;
}

export function validateSmsConsent(payload: Record<string, unknown>): SmsConsentEvent | undefined {
  if (payload.smsOptIn !== undefined && typeof payload.smsOptIn !== "boolean") {
    throw new Error("smsOptIn must be a boolean");
  }
  const raw = payload.smsConsent;
  if (raw === undefined) {
    if (payload.smsOptIn === true) throw new Error("SMS true requires verified twilio_start smsConsent");
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid smsConsent");
  const event = raw as Record<string, unknown>;
  for (const key of ["eventId", "actionId", "phone", "occurredAt"]) {
    if (typeof event[key] !== "string" || !(event[key] as string).trim()) throw new Error(`smsConsent.${key} is required`);
  }
  if (!/^\+[1-9]\d{6,14}$/.test(event.phone as string)) throw new Error("smsConsent.phone must be E164");
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(event.occurredAt as string) ||
      !Number.isFinite(Date.parse(event.occurredAt as string))) throw new Error("smsConsent.occurredAt must be ISO timestamp");
  if (typeof payload.smsOptIn !== "boolean") throw new Error("smsConsent requires smsOptIn");
  if (event.optIn !== undefined && event.optIn !== payload.smsOptIn) throw new Error("smsConsent.optIn mismatch");
  if (!["twilio_start", "twilio_stop", "twilio_21610", "send_gate_repair"].includes(String(payload.source))) throw new Error("Invalid SMS consent source");
  if ((payload.source === "twilio_start") !== payload.smsOptIn) throw new Error("Only verified twilio_start may opt in");
  return { eventId: (event.eventId as string).trim(), actionId: (event.actionId as string).trim(),
    phone: event.phone as string, occurredAt: new Date(event.occurredAt as string).toISOString(),
    ...(event.optIn === undefined ? {} : { optIn: event.optIn as boolean }) };
}

function compareEvents(a: SmsConsentEvent & { optIn: boolean }, b: SmsConsentEvent & { optIn: boolean }) {
  const delta = Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
  return delta || (a.optIn === b.optIn ? 0 : a.optIn ? -1 : 1);
}

export function smsConsentOptOutPhones(state: SmsConsentRevision) {
  return Object.entries(state.phones).filter(([, event]) => !event.optIn).map(([phone]) => phone);
}

// Order each phone independently; the revision serializes the aggregate ERP attribute.
export function advanceSmsConsent(state: SmsConsentRevision | null, event: SmsConsentEvent, optIn: boolean) {
  const desired = { ...event, optIn };
  if (state) {
    const previous = state.phones[event.phone];
    if (previous?.eventId === event.eventId &&
        (previous.optIn !== optIn || previous.occurredAt !== event.occurredAt)) throw new Error("Immutable SMS event conflict");
    if (previous && compareEvents(desired, previous) < 0) {
      return { state, superseded: true };
    }
    if (previous && compareEvents(desired, previous) === 0 && previous.eventId !== event.eventId) {
      return { state, superseded: true };
    }
  }
  const sameEpisode = state && state.current.eventId === event.eventId &&
    state.current.phone === event.phone && state.current.occurredAt === event.occurredAt && state.current.optIn === optIn;
  return { state: { revision: sameEpisode ? state.revision : (state?.revision ?? 0) + 1, current: desired,
    phones: { ...state?.phones, [event.phone]: desired } }, superseded: false };
}

export function smsConsentIsCurrent(payload: Record<string, unknown>, state: SmsConsentRevision | null) {
  if (payload.smsOptIn === undefined) return true;
  if (!state) return payload.smsConsent === undefined && payload.smsRevision === undefined;
  const event = payload.smsConsent as SmsConsentEvent | undefined;
  return Boolean(event && payload.smsRevision === state.revision &&
    event.actionId === state.current.actionId && event.eventId === state.current.eventId &&
    event.phone === state.current.phone && event.occurredAt === state.current.occurredAt &&
    payload.smsOptIn === state.current.optIn);
}
