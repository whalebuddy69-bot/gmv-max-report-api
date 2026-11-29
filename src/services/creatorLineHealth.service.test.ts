import { describe, expect, it, vi } from "vitest";
import { createCreatorLineHealthReader, creatorLineHealthSchema } from "./creatorLineHealth.service";
import { EXTRA_CREATOR_BUDGET_SCOPE_IDS } from "./creatorBudgetScope";

const at = "2026-11-27T12:00:00.000Z";
const key = "health-bridge-key-" + "q".repeat(43);
const env = { CREATOR_WEB_POLICY_BRIDGE_KEY: key };
const fixture = () => ({ schemaVersion: 1 as const, checkedAt: at,
  quota: { state: "AVAILABLE" as string, limit: 200 as number | null, used: 150 as number | null, checkedAt: at, errorCode: null as string | null },
  worker: { lastStartedAt: at, lastCompletedAt: at, inProgress: false, lastErrorCode: null },
  deliveries: { pending: 0, unconfirmed: 3, expired: 1, reserved: 1, lastAcceptedAt: at },
  clients: ["punpan_020", ...EXTRA_CREATOR_BUDGET_SCOPE_IDS].map(clientId => ({ clientId, recipientReady: true, pending: 0, unconfirmed: 0, lastErrorCode: null })),
});
function harness(payload: unknown = fixture(), status = 200, overrides: NodeJS.ProcessEnv = env) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(payload), { status }));
  const read = createCreatorLineHealthReader({ fetchImpl: fetchImpl as typeof fetch, env: overrides, now: () => new Date(at) });
  return { read, fetchImpl };
}
describe("private read-only LINE health bridge", () => {
  it("accepts exact nine or ten during the Allmars77 rollout without dropping an existing scope", async () => {
    const base = fixture(); base.clients = base.clients.filter(client => client.clientId !== "allmars77");
    expect(base.clients).toHaveLength(9);
    await expect(harness(base).read()).resolves.toEqual(base);
    const extra = { clientId: "allmars77", recipientReady: false, pending: 0, unconfirmed: 0, lastErrorCode: null };
    const next = { ...base, clients: [...base.clients, extra] };
    await expect(harness(next).read()).resolves.toEqual(next);
    for (const clients of [next.clients.slice(1), [...base.clients, extra, extra],
      [...base.clients.slice(1), extra], [...base.clients, { ...extra, clientId: "foreign" }]]) {
      await expect(harness({ ...base, clients }).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
    }
  });
  it("uses one fixed GET, never returns credentials or message recipients", async () => {
    const h = harness();
    const result = await h.read();
    expect(result).toEqual(fixture());
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = (h.fetchImpl.mock.calls as unknown as [string, RequestInit][])[0];
    expect(url).toBe("https://whale-buddy-ads-control-plane.onrender.com/internal/automation/line-health");
    expect(options.method).toBe("GET"); expect(options.redirect).toBe("error"); expect(options.body).toBeUndefined();
    expect(options.headers).toMatchObject({ "X-Creator-Web-Key": key });
    expect(JSON.stringify(result)).not.toContain(key);
  });
  it("distinguishes exhausted, unlimited and unavailable quota without inventing successful delivery", () => {
    const exhausted = fixture(); exhausted.quota.used = 200; exhausted.quota.state = "EXHAUSTED";
    expect(creatorLineHealthSchema.parse(exhausted).quota.state).toBe("EXHAUSTED");
    const unlimited = fixture(); unlimited.quota.state = "UNLIMITED"; unlimited.quota.limit = null;
    expect(creatorLineHealthSchema.safeParse(unlimited).success).toBe(true);
    const missing = fixture(); missing.quota.state = "UNAVAILABLE"; missing.quota.errorCode = "LINE_AUTH_ERROR"; missing.quota.used = null;
    expect(creatorLineHealthSchema.safeParse(missing).success).toBe(true);
    missing.quota.errorCode = null;
    expect(creatorLineHealthSchema.safeParse(missing).success).toBe(false);
  });
  it("rejects incomplete, duplicate, unknown or inconsistent states and unreviewed payload fields", async () => {
    const duplicate = fixture(); duplicate.clients[8] = duplicate.clients[0];
    const inconsistent = fixture(); inconsistent.quota.used = 200;
    const unknown = fixture(); unknown.quota.errorCode = "raw-provider-error";
    const stale = fixture(); stale.checkedAt = "2026-11-27T11:58:00.000Z";
    const future = fixture(); future.checkedAt = "2026-11-27T12:00:05.000Z";
    const staleQuota = fixture(); staleQuota.quota.checkedAt = "2026-11-27T11:56:00.000Z";
    for (const payload of [duplicate, inconsistent, unknown, stale, future, staleQuota,
      { ...fixture(), token: key }, { ...fixture(), recipientUserId: "private" },
      { ...fixture(), clients: fixture().clients.slice(1) }, { ...fixture(), clients: [{ ...fixture().clients[0], clientId: "unconfigured" }, ...fixture().clients.slice(1)] }]) {
      await expect(harness(payload).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
    }
  });
  it("does not leak response bodies or fetch with a missing/reused bridge key", async () => {
    for (const status of [401, 403, 429, 500]) await expect(harness({ secret: "private-provider-body" }, status).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
    for (const invalid of [{}, { ...env, JWT_SECRET: key }, { CREATOR_WEB_POLICY_BRIDGE_KEY: "short" }]) {
      const h = harness(fixture(), 200, invalid);
      await expect(h.read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
      expect(h.fetchImpl).not.toHaveBeenCalled();
    }
  });
  it("bounds response size and shares only an in-flight request, not a stale healthy cache", async () => {
    await expect(harness({ payload: "x".repeat(17_000) }).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
    const h = harness();
    const result = await Promise.all([h.read(), h.read(), h.read()]);
    expect(result).toHaveLength(3); expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    await h.read(); expect(h.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("rejects non-finite datetime offsets at every schema boundary instead of passing NaN freshness checks", async () => {
    for (const invalid of ["2026-11-27T12:00:00+99:99", "2026-11-27T12:00:00+24:00"]) {
      const value = fixture();
      for (const payload of [
        { ...value, checkedAt: invalid }, { ...value, quota: { ...value.quota, checkedAt: invalid } },
        { ...value, worker: { ...value.worker, lastStartedAt: invalid } },
        { ...value, worker: { ...value.worker, lastCompletedAt: invalid } },
        { ...value, deliveries: { ...value.deliveries, lastAcceptedAt: invalid } },
      ]) {
        expect(creatorLineHealthSchema.safeParse(payload).success).toBe(false);
        await expect(harness(payload).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
      }
    }
    await expect(harness({ ...fixture(), checkedAt: "2026-11-27T19:00:00+07:00" }).read()).resolves.toMatchObject({ schemaVersion: 1 });
  });
  it("rejects future worker or acceptance evidence without reclassifying old worker history as healthy", async () => {
    const value = fixture(), future = "2026-11-27T12:00:03.000Z";
    for (const payload of [
      { ...value, worker: { ...value.worker, lastStartedAt: future } },
      { ...value, worker: { ...value.worker, lastCompletedAt: future } },
      { ...value, deliveries: { ...value.deliveries, lastAcceptedAt: future } },
    ]) await expect(harness(payload).read()).rejects.toMatchObject({ code: "LINE_HEALTH_UNAVAILABLE" });
    const old = { ...value, worker: { ...value.worker, lastCompletedAt: "2026-11-27T11:00:00.000Z" } };
    await expect(harness(old).read()).resolves.toEqual(old); // UI receives and labels stale worker evidence.
  });
});
