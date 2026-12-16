type Config = { baseUrl: string; endpointName: string; endpointVersion: string; token: string };
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
function field(row: unknown, key: string) {
  const raw = record(row)[key];
  return raw && typeof raw === "object" && "value" in raw ? record(raw).value : raw;
}
const identity = (value: unknown) => typeof value === "string" ? value.trim().toUpperCase() : "";

export async function writeAndVerifyThankYou(config: Config, orderNumber: string, orderType: string | null | undefined,
  request: (input: string, init?: RequestInit) => Promise<Response>, now: () => Date = () => new Date()) {
  const number = identity(orderNumber), type = identity(orderType);
  if (!/^[A-Z0-9_-]{1,64}$/.test(number) || (type && !/^[A-Z0-9_-]{1,16}$/.test(type))) throw Error("Invalid thank-you order identity");
  const url = `${config.baseUrl.replace(/\/+$/, "")}/entity/${config.endpointName}/${config.endpointVersion}/SalesOrder`;
  const headers = { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${config.token}` };
  const payload = { OrderNbr: { value: number }, ...(type ? { OrderType: { value: type } } : {}),
    custom: { Document: { AttributeTHANKYOU: { type: "CustomBooleanField", value: true } } } };
  const put = await request(url, { method: "PUT", headers, body: JSON.stringify(payload), cache: "no-store" });
  if (!put.ok) {
    const error = Object.assign(new Error(`Thank-you mark-sent failed: ${put.status} ${put.statusText}`), { status: put.status });
    throw error;
  }
  await put.text();
  const query = new URLSearchParams({ $filter: `OrderNbr eq '${number}'${type ? ` and OrderType eq '${type}'` : ""}`,
    $top: "2", $custom: "Document.AttributeTHANKYOU" });
  const get = await request(`${url}?${query}`, { method: "GET", headers, cache: "no-store" });
  if (!get.ok) throw Object.assign(new Error(`Thank-you verification GET failed: ${get.status}`), { status: get.status });
  const body: unknown = await get.json();
  const rows: unknown[] = Array.isArray(body) ? body : Array.isArray(record(body).value) ? record(body).value as unknown[] : [];
  if (rows.length !== 1) throw Error("thank_you_verification_failed: expected one order in readback");
  const row = rows[0], actualType = identity(field(row, "OrderType"));
  const saved = record(record(record(row).custom).Document).AttributeTHANKYOU;
  const actual = record(saved).value;
  if (identity(field(row, "OrderNbr")) !== number || !actualType || (type && actualType !== type) || actual !== true) {
    throw Error("thank_you_verification_failed: order identity or THANKYOU=true did not match readback");
  }
  return { verification: { verified: true, source: "ERP_GET", field: "THANKYOU", value: true,
    orderType: actualType, orderNumber: number, verifiedAt: now().toISOString() } };
}
