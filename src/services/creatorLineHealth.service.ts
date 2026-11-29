import { z } from "zod";
import { WebBudgetError } from "./creatorWebBudget.service";

export const CREATOR_LINE_HEALTH_ERRORS = ["LINE_AUTH_ERROR", "LINE_PERMISSION_ERROR", "LINE_RATE_LIMITED",
  "LINE_MONTHLY_QUOTA", "LINE_TRANSPORT_ERROR", "LINE_RESPONSE_UNAVAILABLE", "LINE_REQUEST_REJECTED",
  "LINE_PROVIDER_UNAVAILABLE", "LINE_PROTOCOL_ERROR", "LINE_QUOTA_UNAVAILABLE", "LINE_WORKER_UNAVAILABLE",
  "LINE_RECIPIENT_UNAVAILABLE"] as const;
const instant = z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value)), "Expected a valid instant");
const count = z.number().int().safe().nonnegative();
const code = z.enum(CREATOR_LINE_HEALTH_ERRORS).nullable();
const baseClientIds = ["punpan_020", "srihiw", "nnshop5719", "ashopbytheta", "myushop4", "bubpa_shop189", "koolkool888", "boomkan", "luckyandrich59"] as const;
const clientIds = [...baseClientIds, "allmars77"] as const;
export const creatorLineHealthSchema = z.object({
  schemaVersion: z.literal(1), checkedAt: instant,
  quota: z.object({ state: z.enum(["AVAILABLE", "EXHAUSTED", "UNAVAILABLE", "UNLIMITED"]),
    limit: count.nullable(), used: count.nullable(), checkedAt: instant.nullable(), errorCode: code }).strict(),
  worker: z.object({ lastStartedAt: instant.nullable(), lastCompletedAt: instant.nullable(),
    inProgress: z.boolean(), lastErrorCode: code }).strict(),
  deliveries: z.object({ pending: count, unconfirmed: count, expired: count, reserved: count,
    lastAcceptedAt: instant.nullable() }).strict(),
  clients: z.array(z.object({ clientId: z.enum(clientIds), recipientReady: z.boolean(), pending: count,
    unconfirmed: count, lastErrorCode: code }).strict()).min(baseClientIds.length).max(clientIds.length),
}).strict().refine(value => {
  // Rolling compatibility: the exact original nine are mandatory; only the
  // reviewed Allmars77 scope may be added. Health does not grant ad authority.
  const ids = new Set(value.clients.map(client => client.clientId));
  return ids.size === value.clients.length && baseClientIds.every(id => ids.has(id));
}, "Expected every existing Creator once and only the reviewed optional scope").refine(value => {
  const q = value.quota;
  if (q.state === "UNAVAILABLE") return q.errorCode !== null;
  if (q.checkedAt === null || q.used === null || q.errorCode !== null) return false;
  if (q.state === "UNLIMITED") return q.limit === null;
  return q.limit !== null && (q.state === "EXHAUSTED" ? q.used >= q.limit : q.used < q.limit);
}, "Unverified quota state");
export type CreatorLineHealth = z.infer<typeof creatorLineHealthSchema>;

/** A fixed GET-only bridge. No token, recipient, message text or ad authority crosses it. */
export function createCreatorLineHealthReader({ fetchImpl = fetch, env = process.env, now = () => new Date() }: {
  fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv; now?: () => Date;
} = {}) {
  let inFlight: Promise<CreatorLineHealth> | undefined;
  const unavailable = () => new WebBudgetError("LINE_HEALTH_UNAVAILABLE", 502, "ยังตรวจสถานะ LINE ไม่ได้ ไม่ใช่หลักฐานว่าส่งข้อความสำเร็จ");
  async function read(): Promise<CreatorLineHealth> {
    const key = env.CREATOR_WEB_POLICY_BRIDGE_KEY;
    if (!key || !/^[A-Za-z0-9_-]{43,100}$/.test(key) ||
      [env.JWT_SECRET, env.INTERNAL_API_KEY, env.CREATOR_READ_BRIDGE_KEY, env.CREATOR_BUDGET_TEST_KEY].includes(key)) throw unavailable();
    try {
      const response = await fetchImpl("https://whale-buddy-ads-control-plane.onrender.com/internal/automation/line-health", {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(6000),
        headers: { "X-Creator-Web-Key": key, Accept: "application/json", "Cache-Control": "no-store" },
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > 16_384) throw unavailable();
      const reader = response.body.getReader();
      let bytes = 0;
      const chunks: Buffer[] = [];
      try {
        for (;;) {
          const item = await reader.read();
          if (item.done) break;
          bytes += item.value.byteLength;
          if (bytes > 16_384) { void reader.cancel().catch(() => undefined); throw unavailable(); }
          chunks.push(Buffer.from(item.value));
        }
      } finally { reader.releaseLock(); }
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes(key)) throw unavailable();
      const value = creatorLineHealthSchema.parse(JSON.parse(text));
      const timestamp = now().getTime(), age = timestamp - Date.parse(value.checkedAt);
      if (!Number.isFinite(age) || age < -2000 || age > 90_000 || (value.quota.checkedAt !== null &&
        (Date.parse(value.quota.checkedAt) > timestamp + 2000 || timestamp - Date.parse(value.quota.checkedAt) > 180_000)) ||
        [value.worker.lastStartedAt, value.worker.lastCompletedAt, value.deliveries.lastAcceptedAt]
          .some(at => at !== null && Date.parse(at) > timestamp + 2000)) throw unavailable();
      return value;
    } catch { throw unavailable(); }
  }
  return () => {
    if (!inFlight) inFlight = read().finally(() => { inFlight = undefined; });
    return inFlight;
  };
}
