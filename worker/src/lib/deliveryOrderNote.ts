import { createHash } from "node:crypto";

export type DeliveryOrderNotePayload = { orderType: string; orderNumber: string; reference: string; note: string };
export type DeliveryOrderNoteClient = {
  fetchDeliveryOrderNote(number: string, type: string): Promise<{ id: string; orderType: string; orderNumber: string; note: string }>;
  putDeliveryOrderNote(payload: Record<string, unknown>): Promise<unknown>;
};
export function normalizeDeliveryOrderNote(input: Record<string, unknown> | undefined): DeliveryOrderNotePayload {
  if (!input) throw new Error("note payload required");
  const text = (key: string, limit: number) => {
    const value = input[key];
    if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error(`Invalid ${key}`);
    return value.trim();
  };
  const payload = { orderType: text("orderType",16).toUpperCase(), orderNumber: text("orderNumber",64).toUpperCase(),
    reference: text("reference",256), note: text("note",8192) };
  if (!/^[A-Z0-9_-]+$/.test(payload.orderType) || !/^[A-Z0-9_-]+$/.test(payload.orderNumber)) throw new Error("Invalid order identity");
  if (payload.note.split(/\r?\n/).filter(line=>line.trim()).some(line=>!line.startsWith("Automation:"))) throw new Error("Every note entry must start Automation:");
  return payload;
}
export function deliveryOrderNoteMarker(payload: DeliveryOrderNotePayload) {
  const hash = createHash("sha256").update(JSON.stringify([payload.orderType,payload.orderNumber,payload.reference])).digest("hex");
  return `[Automation reference: ${hash}]`;
}

// Caller must hold the per-order database lock throughout read/append/readback.
export async function processDeliveryOrderNoteJob(input: Record<string, unknown> | undefined, client: DeliveryOrderNoteClient) {
  const payload = normalizeDeliveryOrderNote(input);
  const marker = deliveryOrderNoteMarker(payload);
  const entry = `${payload.note} ${marker}`;
  const current = await client.fetchDeliveryOrderNote(payload.orderNumber,payload.orderType);
  const assertIdentity = (row: typeof current) => {
    if (!row.id || row.orderType !== payload.orderType || row.orderNumber !== payload.orderNumber) throw new Error("Note order identity mismatch");
  };
  assertIdentity(current);
  if (current.note.includes(marker)) {
    if (!current.note.includes(entry)) throw new Error("Note reference content conflict; manual review required");
    return { status:"already_written", verified:true, orderType:payload.orderType, orderNumber:payload.orderNumber, reference:payload.reference, marker };
  }
  const next = `${current.note}${current.note ? "\n\n" : ""}${entry}`;
  if (next.length > 60000) throw new Error("Order note capacity exceeded; existing notes preserved");
  const latest = await client.fetchDeliveryOrderNote(payload.orderNumber,payload.orderType);
  assertIdentity(latest);
  if (latest.id !== current.id || latest.note !== current.note) throw new Error("Order note changed during append; retry with a fresh read");
  await client.putDeliveryOrderNote({ id:current.id, OrderType:{value:payload.orderType}, OrderNbr:{value:payload.orderNumber}, note:{value:next} });
  const after = await client.fetchDeliveryOrderNote(payload.orderNumber,payload.orderType);
  assertIdentity(after);
  if (after.id !== current.id || !after.note.startsWith(current.note) || !after.note.includes(entry)) throw new Error("Order note readback verification failed");
  return { status:"written", verified:true, orderType:payload.orderType, orderNumber:payload.orderNumber, reference:payload.reference, marker };
}
