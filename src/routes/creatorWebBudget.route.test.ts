import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";

const auth = vi.hoisted(() => ({ verifyToken: vi.fn(), loadSessionUser: vi.fn() }));
vi.mock("../db/dataSource", () => ({ AppDataSource: {} }));
vi.mock("../services/auth.service", async importOriginal => ({
  ...await importOriginal<typeof import("../services/auth.service")>(), ...auth,
}));
import { AuthError } from "../services/auth.service";
import { createCreatorWebBudgetService, WebBudgetError } from "../services/creatorWebBudget.service";
import { EXTRA_CREATOR_BUDGET_SCOPE_IDS, type CreatorBudgetScope } from "../services/creatorBudgetScope";
import { creatorLineHealthSchema } from "../services/creatorLineHealth.service";
import type { CreatorBudgetRecoveryRecord, CreatorBudgetRecoveryRequest } from "../services/creatorBudgetRecovery.store";
import { CREATOR_WEB_BUDGET_ORIGIN, createCreatorWebBudgetRouter } from "./creatorWebBudget.route";

const PRIVATE_ERROR = "test-secret-that-must-not-leak";
const ID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const PREPARE = { expectedCampaignId: "90000000000001", expectedBudgetMinor: 120000, targetBudgetMinor: 150000 };
const CONFIRM = { operationId: ID, nativeAutoOff: true, noConcurrentChanges: true };
const HEADERS = { Authorization: "Bearer operator", Origin: CREATOR_WEB_BUDGET_ORIGIN, "Content-Type": "application/json" };
let server: Server | undefined;
beforeEach(() => {
  auth.verifyToken.mockImplementation((token: string) => {
    if (token === "operator") return { sub: 27, role: "viewer", iat: 1 };
    if (token === "report-admin") return { sub: 42, role: "admin", iat: 1 };
    throw new AuthError(PRIVATE_ERROR);
  });
  auth.loadSessionUser.mockImplementation(async (payload: { role: string }) => ({ role: payload.role }));
});
afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  server = undefined;
  vi.resetAllMocks();
});

async function start({ viewerIds = "27,42", operatorIds = "27", extraCapConfigured = true, withContinuous = false, withSrihiwContinuous = false,
  withVerifiedContinuous = false, withBubpaRecovery = false, withMyuRecovery = false, withLineHealth = false } = {}) {
  const service: ReturnType<typeof createCreatorWebBudgetService> = {
    status: vi.fn(async operator => ({ clientId: "punpan_020", mode: operator ? "dry-run" : "disabled", cap: null, canPrepare: false, capEditAllowed: false })),
    prepare: vi.fn(async (_id, value) => ({ operationId: ID, mode: "dry-run", campaignId: value.expectedCampaignId,
      currentBudgetMinor: value.expectedBudgetMinor, targetBudgetMinor: value.targetBudgetMinor, projectedClientSpendMinor: 240000,
      cap: { campaignCapMinor: 600000, clientDailyCapMinor: 800000, revision: 3, locked: false, readAt: "2026-06-09T04:00:00.000Z" },
      expiresAt: "2026-06-09T04:02:00.000Z" })),
    confirm: vi.fn(async (_id, value, recheck) => ({ operationId: value.operationId, observedBudgetMinor: null,
      status: await recheck() ? "SIMULATED" : "NOT_SENT" })),
    operation: vi.fn(async (_id, operationId) => ({ operationId, status: "NOT_SENT", observedBudgetMinor: null })),
  };
  const capEditor = {
    status: vi.fn(async (_client: CreatorBudgetScope) => ({ cap: null, capEditAllowed: true })),
    update: vi.fn(async (_client: CreatorBudgetScope, _id: number, revision: number, capMinor: number, recheck: () => Promise<boolean>) => {
      if (!await recheck()) throw new AuthError(PRIVATE_ERROR);
      return { revision: revision + 1, capMinor };
    }),
  };
  const srihiwService: typeof service = { ...service,
    status: vi.fn(async operator => ({ clientId: "srihiw", mode: operator ? "live" : "disabled", cap: null, canPrepare: false, capEditAllowed: false })),
    prepare: vi.fn(vi.mocked(service.prepare).getMockImplementation()), confirm: vi.fn(vi.mocked(service.confirm).getMockImplementation()),
    operation: vi.fn(async (_id, operationId) => ({ operationId, status: "NOT_SENT", observedBudgetMinor: null })),
  };
  const autoService = {
    status: vi.fn(async (operator: boolean, _ownerId?: number, view?: "summary") => ({ clientId: "punpan_020" as CreatorBudgetScope, mode: "shadow" as const,
      grant: null, canArm: false, canStop: false, preview: null, blockers: ["CONTEXT_UNAVAILABLE"],
      ...(view === "summary" ? { overviewState: operator ? "off" as const : null } : {}) })),
    arm: vi.fn(async (_owner: number, _input: unknown, recheck: () => Promise<boolean>) => {
      if (!await recheck()) throw new AuthError(PRIVATE_ERROR);
      return { grantId: ID, expiresAt: "2026-06-09T04:02:00.000Z" };
    }),
    stop: vi.fn(async (_owner: number, _grantId: string) => ({ stopped: true })),
    tick: vi.fn(async () => {}),
  };
  const mockScoped = (clientId: "nnshop5719" | "ashopbytheta" | "myushop4" | "bubpa_shop189" | "koolkool888" | "boomkan") => ({
    service: { ...srihiwService,
      status: vi.fn(async () => ({ clientId, mode: "disabled" as const, cap: null, canPrepare: false, capEditAllowed: false })),
      confirm: vi.fn(vi.mocked(service.confirm).getMockImplementation()),
    },
    autoService: { ...autoService, status: vi.fn(async (operator: boolean, _ownerId?: number, view?: "summary") => ({ clientId, mode: "shadow" as const, grant: null,
      canArm: false, canStop: false, preview: null, blockers: ["CONTEXT_UNAVAILABLE"], ...(view === "summary" ? { overviewState: operator ? "off" as const : null } : {}) })) },
  });
  const nn = mockScoped("nnshop5719"), ashop = mockScoped("ashopbytheta");
  const continuous = {
    status: vi.fn(async (operator: boolean, _ownerId?: number, view?: "summary") => ({ clientId: "punpan_020" as const, strategy: "continuous" as const,
      mode: "live" as const, grant: null, continuousSession: null, canArm: view === undefined, canStop: false, preview: null, blockers: [],
      ...(view === "summary" ? { overviewState: operator ? "off" as const : null } : {}) })),
    arm: vi.fn(async (_owner: number, _input: unknown, recheck: () => Promise<boolean>) => {
      if (!await recheck()) throw new AuthError(PRIVATE_ERROR);
      return { sessionId: ID, startedAt: "2026-06-09T04:00:00.000Z" };
    }),
    stop: vi.fn(async (_owner: number, _session: string) => ({ stopped: true })),
    enableCampaignFollow: vi.fn(async (_owner: number, _session: string, recheck: () => Promise<boolean>) => {
      if (!await recheck()) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "operator changed");
      return { following: true as const };
    }),
    tick: vi.fn(async () => {}),
  };
  const app = express();
  const sriAuto = { ...continuous, arm: vi.fn(continuous.arm.getMockImplementation()), stop: vi.fn(continuous.stop.getMockImplementation()),
    status: vi.fn(async (...args: Parameters<typeof continuous.status>) => ({ ...await continuous.status(...args), clientId: "srihiw" as const, evidenceMode: "spend-trend" as const })) };
  const diagnostics = vi.fn(async (_owner: number) => ({ history: [] }));
  const roomScope = (clientId: "ashopbytheta" | "myushop4" | "bubpa_shop189" | "koolkool888" | "boomkan") => ({ ...continuous,
    arm: vi.fn(continuous.arm.getMockImplementation()), stop: vi.fn(continuous.stop.getMockImplementation()),
    enableCampaignFollow: vi.fn(continuous.enableCampaignFollow.getMockImplementation()),
    status: vi.fn(async (...args: Parameters<typeof continuous.status>) => ({ ...await continuous.status(...args), clientId })) });
  const shopRoom = roomScope("ashopbytheta"), myuRoom = roomScope("myushop4"), bubpaRoom = roomScope("bubpa_shop189"), koolRoom = roomScope("koolkool888");
  const boomService = mockScoped("boomkan").service, boomRoom = roomScope("boomkan");
  const bubpaService = mockScoped("bubpa_shop189").service;
  const recoverUnknown = vi.fn(async (ownerId: number, input: CreatorBudgetRecoveryRequest, recheck: () => Promise<boolean>) => {
    if (!await recheck()) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "สิทธิ์เปลี่ยนก่อนกู้คืน");
    return { ...input, clientId: "bubpa_shop189", operatorUserId: ownerId, revision: 1, oldSessionId: ID,
      status: "QUARANTINED", historicalOutcome: "OUTCOME_UNKNOWN", initialEvidence: { privateDetail: PRIVATE_ERROR },
      finalEvidence: null, receipt: null, stagedAt: "2026-06-09T04:00:00.000Z", quarantinedAt: "2026-06-09T04:01:00.000Z" } as unknown as CreatorBudgetRecoveryRecord;
  });
  const myuReview = vi.fn(async (_ownerId: number) => ({ clientId: "myushop4", state: "AVAILABLE", ...MYU_REVIEW } as const));
  const recoverMyu = vi.fn(async (...args: Parameters<typeof recoverUnknown>) =>
    ({ ...await recoverUnknown(...args), clientId: "myushop4" as const }));
  const lineHealth = vi.fn(async () => creatorLineHealthSchema.parse({ schemaVersion: 1, checkedAt: "2026-11-27T12:00:00.000Z",
    quota: { state: "EXHAUSTED", limit: 200, used: 200, checkedAt: "2026-11-27T12:00:00.000Z", errorCode: null },
    worker: { lastStartedAt: null, lastCompletedAt: null, inProgress: false, lastErrorCode: null },
    deliveries: { pending: 0, unconfirmed: 2, expired: 0, reserved: 1, lastAcceptedAt: null },
    clients: ["punpan_020", ...EXTRA_CREATOR_BUDGET_SCOPE_IDS].map(clientId => ({ clientId, recipientReady: true, pending: 0, unconfirmed: 0, lastErrorCode: null })) }));
  app.use("/automation/budget", createCreatorWebBudgetRouter({ viewerIds: () => viewerIds, operatorIds: () => operatorIds, service,
    autoService, capEditor, extraConfigured: () => extraCapConfigured,
    continuousAutoService: withContinuous ? continuous : undefined,
    autoDiagnostics: diagnostics,
    lineHealth: withLineHealth ? lineHealth : undefined,
    extraScopes: { srihiw: { service: srihiwService, continuousAutoService: withSrihiwContinuous ? sriAuto : undefined }, nnshop5719: nn,
      ashopbytheta: { ...ashop, continuousAutoService: withVerifiedContinuous ? shopRoom : undefined },
      ...(withMyuRecovery ? { myushop4: { service: mockScoped("myushop4").service, continuousAutoService: myuRoom,
        recoveryView: myuReview, recoverUnknown: recoverMyu } } : {}),
      ...(withVerifiedContinuous ? { ...(!withMyuRecovery ? { myushop4: { service: mockScoped("myushop4").service, continuousAutoService: myuRoom } } : {}),
        koolkool888: { service: mockScoped("koolkool888").service, continuousAutoService: koolRoom },
        boomkan: { service: boomService, continuousAutoService: boomRoom } } : {}),
      ...(withVerifiedContinuous || withBubpaRecovery ? { bubpa_shop189: { service: bubpaService,
        continuousAutoService: withVerifiedContinuous ? bubpaRoom : undefined, recoverUnknown: withBubpaRecovery ? recoverUnknown : undefined } } : {}) } }));
  // Prove this route does not run the general application parser first.
  app.use(express.json());
  server = await new Promise<Server>(resolve => { const instance = app.listen(0, "127.0.0.1", () => resolve(instance)); });
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}/automation/budget`;
  const post = (route: string, body = JSON.stringify(PREPARE), headers = HEADERS) => fetch(base + route, { method: "POST", headers, body });
  return { service, srihiwService, autoService, base, post, capEditor, nn, ashop, continuous, sriAuto, diagnostics, shopRoom, myuRoom, bubpaRoom, koolRoom, boomService, boomRoom,
    bubpaService, recoverUnknown, recoverMyu, myuReview, lineHealth, setOperatorIds: (value: string) => { operatorIds = value; } };
}

const MYU_REVIEW = { recoveryId: "ad0fc3ce-d3fa-4fff-bc4f-8ae5df4af33a", oldOperationId: "8841611d-cd8c-4169-9015-20585c32c027",
  oldCampaignId: "1882800587652257", newCampaignId: "1883390606997521" } as const;
describe("Audited Myu historical UNKNOWN recovery HTTP scope", () => {
  const getPath = "/myushop4/recovery/status", postPath = "/myushop4/recover-unknown";
  it("keeps read-only review private and allows only the reviewed, acknowledged tuple on POST", async () => {
    const h = await start({ withMyuRecovery: true });
    expect((await fetch(h.base + getPath)).status).toBe(401);
    expect((await fetch(h.base + getPath, { headers: { Authorization: "Bearer report-admin" } })).status).toBe(403);
    expect(h.myuReview).not.toHaveBeenCalled();
    expect(await (await fetch(h.base + getPath, { headers: HEADERS })).json()).toEqual({ clientId: "myushop4", state: "AVAILABLE", ...MYU_REVIEW });
    expect(h.recoverMyu).not.toHaveBeenCalled();
    for (const changed of [{ newCampaignId: "1880000000000000" }, { oldOperationId: ID }, { acknowledgedUnknown: false }]) {
      expect((await h.post(postPath, JSON.stringify({ ...MYU_REVIEW, acknowledgedUnknown: true, ...changed }))).status).toBe(400);
    }
    expect(h.recoverMyu).not.toHaveBeenCalled();
    const accepted = await h.post(postPath, JSON.stringify({ ...MYU_REVIEW, acknowledgedUnknown: true }));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ clientId: "myushop4", recoveryId: MYU_REVIEW.recoveryId,
      oldCampaignId: MYU_REVIEW.oldCampaignId, newCampaignId: MYU_REVIEW.newCampaignId, status: "QUARANTINED", historicalOutcome: "OUTCOME_UNKNOWN" });
    expect(h.myuRoom.arm).not.toHaveBeenCalled();
  });
});

describe("Automation web budget HTTP boundary", () => {
  it("exposes LINE health only as a private fixed-scope operator GET and never an ad command", async () => {
    const h = await start({ withLineHealth: true });
    expect((await fetch(h.base + "/line-health")).status).toBe(401);
    expect((await fetch(h.base + "/line-health", { headers: { Authorization: "Bearer report-admin" } })).status).toBe(403);
    expect((await fetch(h.base + "/line-health?token=private", { headers: HEADERS })).status).toBe(400);
    const result = await fetch(h.base + "/line-health", { headers: HEADERS });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toMatchObject({ schemaVersion: 1, quota: { state: "EXHAUSTED", limit: 200, used: 200 } });
    expect(h.lineHealth).toHaveBeenCalledTimes(1);
    expect((await h.post("/line-health", "{}")).status).toBe(404);
    expect(h.service.confirm).not.toHaveBeenCalled(); expect(h.service.prepare).not.toHaveBeenCalled();
    expect(h.autoService.arm).not.toHaveBeenCalled(); expect(h.capEditor.update).not.toHaveBeenCalled();
  });

  it("does not return retained LINE health after the operator is revoked during the read", async () => {
    const h = await start({ withLineHealth: true });
    h.lineHealth.mockImplementationOnce(async () => { h.setOperatorIds(""); return { quota: { state: "EXHAUSTED" } } as never; });
    const result = await fetch(h.base + "/line-health", { headers: HEADERS });
    expect(result.status).toBe(403);
    expect(JSON.stringify(await result.json())).not.toContain("EXHAUSTED");
  });

  it("never routes new Creator arm calls to legacy or spend-trend authority", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const base = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor, expectedPolicyRevision: 2 };
    const verified = { ...base, expectedLiveSessionId: "12345678901234", nativeAutoOff: true, noConcurrentChanges: true, evidenceMode: "verified-room-spend-trend" };
    for (const [id, scope] of [["ashopbytheta", h.shopRoom], ["myushop4", h.myuRoom], ["bubpa_shop189", h.bubpaRoom]] as const) {
      expect((await h.post(`/${id}/auto/arm`, JSON.stringify({ ...base, evidenceMode: "spend-trend" }))).status).toBe(400);
      expect((await h.post(`/${id}/auto/arm`, JSON.stringify({ ...verified, evidenceMode: undefined }))).status).toBe(400);
      expect((await h.post(`/${id}/auto/arm`, JSON.stringify({ ...verified, noConcurrentChanges: false }))).status).toBe(400);
      expect((await h.post(`/${id}/auto/arm`, JSON.stringify(verified))).status).toBe(200);
      expect(scope.arm).toHaveBeenCalledTimes(1);
      expect(scope.arm).toHaveBeenCalledWith(27, verified, expect.any(Function));
    }
    expect(h.continuous.arm).not.toHaveBeenCalled();
    expect(h.autoService.arm).not.toHaveBeenCalled();
  });

  it("routes only explicit verified-room persistent consent to Koolkool's own service", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const path = "/koolkool888/auto/arm";
    const input = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true, allowExhaustedRecovery: true, keepAutoAcrossRooms: true };
    expect((await h.post(path, JSON.stringify({ ...input, evidenceMode: "spend-trend" }))).status).toBe(400);
    expect((await h.post(path, JSON.stringify({ ...input, nativeAutoOff: false }))).status).toBe(400);
    expect((await h.post(path, JSON.stringify(input))).status).toBe(200);
    expect(h.koolRoom.arm).toHaveBeenCalledTimes(1);
    expect(h.koolRoom.arm).toHaveBeenCalledWith(27, input, expect.any(Function));
    expect(h.bubpaRoom.arm).not.toHaveBeenCalled();
    expect(h.continuous.arm).not.toHaveBeenCalled();
    expect(h.autoService.arm).not.toHaveBeenCalled();
  });

  it("passes future-campaign consent only for the exact fully-attested persistent arm payload", async () => {
    const h = await start({ withVerifiedContinuous: true, withContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true, allowExhaustedRecovery: true, keepAutoAcrossRooms: true, followCampaigns: true };
    for (const patch of [{ followCampaigns: false }, { autoDetectLive: false }, { allowExhaustedRecovery: false },
      { keepAutoAcrossRooms: undefined }, { noConcurrentChanges: false }, { wrongCreator: "punpan_020" }]) {
      expect((await h.post("/ashopbytheta/auto/arm", JSON.stringify({ ...payload, ...patch }))).status).toBe(400);
    }
    expect((await h.post("/ashopbytheta/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.shopRoom.arm).toHaveBeenCalledTimes(1);
    expect(h.shopRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.continuous.arm).not.toHaveBeenCalled();
  });

  it("upgrades only the owner's existing session on explicit consent, without stopping or arming", async () => {
    const h = await start({ withVerifiedContinuous: true, withContinuous: true });
    const path = "/myushop4/auto/follow", payload = { sessionId: ID, acknowledgedCampaignFollow: true };
    const read = await fetch(h.base + path, { headers: HEADERS });
    expect(read.status).toBe(405);
    expect(read.headers.get("allow")).toBe("POST");
    expect((await h.post(path, JSON.stringify(payload), { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect((await h.post(path, JSON.stringify(payload), { ...HEADERS, Origin: "https://outside.example" })).status).toBe(403);
    expect((await h.post(path, JSON.stringify({ ...payload, acknowledgedCampaignFollow: false }))).status).toBe(400);
    expect((await h.post(path, JSON.stringify({ ...payload, campaignId: PREPARE.expectedCampaignId }))).status).toBe(400);
    expect((await h.post(path, JSON.stringify({ ...payload, sessionId: "not-verified" }))).status).toBe(400);
    expect(await (await h.post(path, JSON.stringify(payload))).json()).toEqual({ following: true });
    expect(h.myuRoom.enableCampaignFollow).toHaveBeenCalledTimes(1);
    expect(h.myuRoom.enableCampaignFollow).toHaveBeenCalledWith(27, ID, expect.any(Function));
    for (const scope of [h.myuRoom, h.continuous]) {
      expect(scope.arm).not.toHaveBeenCalled();
      expect(scope.stop).not.toHaveBeenCalled();
    }
  });

  it("keeps Boomkan readiness and persistent arm isolated from all existing Creator routes", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const read = await fetch(h.base + "/boomkan/auto/status?view=detect-live", { headers: HEADERS });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ clientId: "boomkan", strategy: "continuous" });
    expect(h.boomRoom.status).toHaveBeenCalledWith(true, 27, "detect-live");
    const input = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true, allowExhaustedRecovery: true, keepAutoAcrossRooms: true };
    for (const changed of [{ evidenceMode: "spend-trend" }, { nativeAutoOff: false }, { durationMinutes: 60 }]) {
      expect((await h.post("/boomkan/auto/arm", JSON.stringify({ ...input, ...changed }))).status).toBe(400);
    }
    expect((await h.post("/boomkan/auto/arm", JSON.stringify(input))).status).toBe(200);
    expect(h.boomRoom.arm).toHaveBeenCalledWith(27, input, expect.any(Function));
    for (const other of [h.continuous, h.sriAuto, h.shopRoom, h.myuRoom, h.bubpaRoom, h.koolRoom, h.autoService]) {
      expect(other.arm).not.toHaveBeenCalled();
    }
  });

  it("lets the operator set Boomkan's own first ceiling without submitting a TikTok budget", async () => {
    const h = await start({ withVerifiedContinuous: true });
    const payload = JSON.stringify({ expectedRevision: 0, capMinor: 1_000_000 });
    expect((await h.post("/cap/boomkan", payload, { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect(await (await h.post("/cap/boomkan", payload)).json()).toEqual({ revision: 1, capMinor: 1_000_000 });
    expect(h.capEditor.update).toHaveBeenCalledWith("boomkan", 27, 0, 1_000_000, expect.any(Function));
    expect(h.boomService.confirm).not.toHaveBeenCalled();
    expect(h.boomRoom.arm).not.toHaveBeenCalled();
  });

  it("permits waiting-for-LIVE for continuous registered scopes without falling through to a legacy grant", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true, withSrihiwContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true, evidenceMode: "verified-room-spend-trend" };
    expect((await h.post("/ashopbytheta/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect((await h.post("/myushop4/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect((await h.post("/srihiw/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect((await h.post("/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect((await h.post("/nnshop5719/auto/arm", JSON.stringify(payload))).status).toBe(400);
    expect(h.shopRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.bubpaRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.myuRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.sriAuto.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.continuous.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
  });

  it("passes explicit auto-detect consent only for an attested scoped hybrid Auto arm", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true };
    expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.bubpaRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify({ ...payload, autoDetectLive: false }))).status).toBe(400);
    expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify({ ...payload, nativeAutoOff: false }))).status).toBe(400);
    expect((await h.post("/auto/arm", JSON.stringify({ expectedCampaignId: PREPARE.expectedCampaignId,
      expectedBudgetMinor: PREPARE.expectedBudgetMinor, expectedPolicyRevision: 2, evidenceMode: "spend-trend", autoDetectLive: true }))).status).toBe(400);
    expect(h.bubpaRoom.arm).toHaveBeenCalledTimes(1);
    expect((await fetch(h.base + "/bubpa_shop189/auto/status?view=detect-live", { headers: HEADERS })).status).toBe(200);
    expect(h.bubpaRoom.status).toHaveBeenCalledWith(true, 27, "detect-live");
    expect((await fetch(h.base + "/bubpa_shop189/auto/status", { headers: HEADERS })).status).toBe(200);
    expect(h.bubpaRoom.status).toHaveBeenLastCalledWith(true, 27);
  });

  it("accepts exhausted recovery only with explicit auto-detect consent and both attestations", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true, allowExhaustedRecovery: true };
    expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.bubpaRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    for (const change of [{ autoDetectLive: undefined }, { allowExhaustedRecovery: false }, { noConcurrentChanges: false }]) {
      expect((await h.post("/bubpa_shop189/auto/arm", JSON.stringify({ ...payload, ...change }))).status).toBe(400);
    }
    expect(h.bubpaRoom.arm).toHaveBeenCalledTimes(1);
  });

  it("accepts persistent authority only as a literal opt-in for an exact attested auto-detect scope", async () => {
    const h = await start({ withContinuous: true, withVerifiedContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, expectedLiveSessionId: null, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: "verified-room-spend-trend", autoDetectLive: true, allowExhaustedRecovery: true, keepAutoAcrossRooms: true };
    expect((await h.post("/myushop4/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.myuRoom.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    for (const change of [{ autoDetectLive: undefined }, { keepAutoAcrossRooms: false }, { allowExhaustedRecovery: false }, { nativeAutoOff: false }]) {
      expect((await h.post("/myushop4/auto/arm", JSON.stringify({ ...payload, ...change }))).status).toBe(400);
    }
    expect(h.myuRoom.arm).toHaveBeenCalledTimes(1);
  });

  it("keeps Srihiw continuous arm isolated and Ppan diagnostics limited to operators", async () => {
    const h = await start({ withContinuous: true, withSrihiwContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, evidenceMode: "spend-trend" };
    expect((await h.post("/srihiw/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.sriAuto.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.continuous.arm).not.toHaveBeenCalled();
    expect((await h.post("/srihiw/auto/stop", JSON.stringify({ sessionId: ID }))).status).toBe(200);
    expect(h.sriAuto.stop).toHaveBeenCalledWith(27, ID);
    expect((await fetch(h.base + "/auto/diagnostics", { headers: { Authorization: "Bearer report-admin" } })).status).toBe(403);
    expect((await fetch(h.base + "/srihiw/auto/diagnostics", { headers: HEADERS })).status).toBe(404);
    expect((await fetch(h.base + "/auto/diagnostics", { headers: HEADERS })).status).toBe(200);
    expect(h.diagnostics).toHaveBeenCalledWith(27);
  });
  it("uses authenticated viewer access for cap status, no-store even for an anonymous request", async () => {
    const h = await start();
    const missing = await fetch(h.base + "/status");
    expect(missing.status).toBe(401); expect(missing.headers.get("cache-control")).toBe("no-store");
    const read = await fetch(h.base + "/status", { headers: { Authorization: "Bearer report-admin" } });
    expect(read.status).toBe(200); expect(await read.json()).toMatchObject({ mode: "disabled" });
    expect(h.service.status).toHaveBeenCalledWith(false);
  });

  it.each(["27,", "42", ""]) ("requires operator and viewer grant (operator allowlist %j)", async operatorIds => {
    const h = await start({ operatorIds });
    expect((await h.post("/prepare")).status).toBe(403);
    expect(h.service.prepare).not.toHaveBeenCalled();
  });

  it("rejects internal key and untrusted/missing Origin before proposal handling", async () => {
    const h = await start();
    expect((await h.post("/prepare", JSON.stringify(PREPARE), { ...HEADERS, Authorization: "", "X-Api-Key": "operator" } as typeof HEADERS)).status).toBe(401);
    expect((await h.post("/prepare", JSON.stringify(PREPARE), { ...HEADERS, Origin: "https://report.whalebuddy69.com.attacker.test" })).status).toBe(403);
    expect((await h.post("/prepare", JSON.stringify(PREPARE), { ...HEADERS, Origin: "" })).status).toBe(403);
    expect(h.service.prepare).not.toHaveBeenCalled();
  });

  it("uses separate exact scope and operator identity for cap updates, never the TikTok writer", async () => {
    const h = await start();
    const r = await fetch(h.base + "/cap/srihiw", { headers: { Authorization: "Bearer report-admin" } });
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ clientId: "srihiw", cap: null, capEditAllowed: false });
    const input = JSON.stringify({ expectedRevision: 0, capMinor: 450000 });
    expect((await h.post("/cap", input)).status).toBe(400);
    expect((await h.post("/cap/other", input)).status).toBe(404);
    expect((await h.post("/cap/srihiw", input, { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect((await h.post("/cap/srihiw", input, { ...HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    expect((await h.post("/cap/srihiw", JSON.stringify({ expectedRevision: 0, capMinor: 450000, actorUserId: 42 }))).status).toBe(400);
    expect(await (await h.post("/cap/srihiw", input)).json()).toEqual({ revision: 1, capMinor: 450000 });
    expect(h.capEditor.update).toHaveBeenCalledTimes(1);
    expect(h.capEditor.update).toHaveBeenCalledWith("srihiw", 27, 0, 450000, expect.any(Function));
    expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("rejects Srihiw cap lookup/update if the verified registry did not configure this Creator", async () => {
    const h = await start({ extraCapConfigured: false });
    expect((await fetch(h.base + "/cap/srihiw", { headers: HEADERS })).status).toBe(404);
    expect((await h.post("/cap/srihiw", JSON.stringify({ expectedRevision: 0, capMinor: 450000 }))).status).toBe(404);
    expect(h.capEditor.status).not.toHaveBeenCalled();
    expect(h.capEditor.update).not.toHaveBeenCalled();
    expect((await h.post("/srihiw/confirm", JSON.stringify(CONFIRM))).status).toBe(404);
    expect(h.srihiwService.confirm).not.toHaveBeenCalled();
    expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("routes Srihiw operation recovery, preparation and confirmation only to Srihiw's service", async () => {
    const h = await start();
    const s = await fetch(h.base + "/srihiw/status", { headers: HEADERS });
    expect(await s.json()).toMatchObject({ clientId: "srihiw", mode: "live", canPrepare: false });
    expect((await fetch(h.base + "/srihiw/operations/" + ID, { headers: HEADERS })).status).toBe(200);
    expect((await h.post("/srihiw/prepare")).status).toBe(200);
    expect((await h.post("/srihiw/confirm", JSON.stringify(CONFIRM))).status).toBe(200);
    expect(h.srihiwService.operation).toHaveBeenCalledWith(27, ID);
    expect(h.srihiwService.prepare).toHaveBeenCalledWith(27, PREPARE);
    expect(h.srihiwService.confirm).toHaveBeenCalledWith(27, CONFIRM, expect.any(Function));
    for (const route of ["/Srihiw/confirm", "/other/confirm", "/%73rihiw/confirm"]) {
      expect((await h.post(route, JSON.stringify(CONFIRM))).status).toBe(404);
    }
    expect(h.service.status).not.toHaveBeenCalled(); expect(h.service.operation).not.toHaveBeenCalled();
    expect(h.service.prepare).not.toHaveBeenCalled(); expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("keeps shadow read and future pilot controls in the exact authorized Creator scope", async () => {
    const h = await start();
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, durationMinutes: 60, nativeAutoOff: true, noConcurrentChanges: true };
    expect((await fetch(h.base + "/auto/status")).status).toBe(401);
    const shadow = await fetch(h.base + "/auto/status", { headers: { Authorization: "Bearer report-admin" } });
    expect(shadow.headers.get("cache-control")).toBe("no-store");
    expect(await shadow.json()).toMatchObject({ clientId: "punpan_020", mode: "shadow" });
    expect(h.autoService.status).toHaveBeenCalledWith(false, 42);
    expect((await h.post("/auto/arm", JSON.stringify(payload), { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect((await h.post("/auto/arm", JSON.stringify(payload), { ...HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    expect((await h.post("/auto/arm", JSON.stringify({ ...payload, ownerId: 42 }))).status).toBe(400);
    expect((await h.post("/srihiw/auto/arm", JSON.stringify(payload))).status).toBe(404);
    expect((await h.post("/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.autoService.arm).toHaveBeenCalledTimes(1);
    expect(h.autoService.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect((await h.post("/auto/stop", JSON.stringify({ grantId: ID }))).status).toBe(200);
    expect(h.autoService.stop).toHaveBeenCalledWith(27, ID);
    expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("never falls back to Ppan or another account for new cap, auto status or confirmation routes", async () => {
    const h = await start();
    expect(await (await fetch(h.base + "/nnshop5719/auto/status", { headers: HEADERS })).json()).toMatchObject({ clientId: "nnshop5719" });
    expect(await (await fetch(h.base + "/ashopbytheta/status", { headers: HEADERS })).json()).toMatchObject({ clientId: "ashopbytheta" });
    expect(await (await h.post("/cap/ashopbytheta", JSON.stringify({ expectedRevision: 0, capMinor: 450000 }))).json()).toEqual({ revision: 1, capMinor: 450000 });
    expect(h.capEditor.update).toHaveBeenCalledWith("ashopbytheta", 27, 0, 450000, expect.any(Function));
    expect((await h.post("/nnshop5719/confirm", JSON.stringify(CONFIRM))).status).toBe(200);
    expect(h.nn.service.confirm).toHaveBeenCalledWith(27, CONFIRM, expect.any(Function));
    expect(h.ashop.service.confirm).not.toHaveBeenCalled();
    expect(h.service.confirm).not.toHaveBeenCalled();
    expect((await h.post("/NNSHOP5719/confirm", JSON.stringify(CONFIRM))).status).toBe(404);
  });

  it("only accepts the exact summary query on GET Auto status and preserves scoped authorization", async () => {
    const h = await start({ withContinuous: true, withSrihiwContinuous: true });
    for (const path of ["/auto/status?view=summary&campaignId=1", "/auto/status?view=summary&view=summary", "/auto/status?view=full", "/status?view=summary"]) {
      expect((await fetch(h.base + path, { headers: HEADERS })).status).toBe(400);
    }
    expect((await h.post("/auto/status?view=summary")).status).toBe(400);
    expect((await fetch(h.base + "/auto/status?view=summary")).status).toBe(401);
    expect(h.continuous.status).not.toHaveBeenCalled();
    expect(await (await fetch(h.base + "/nnshop5719/auto/status?view=summary", { headers: HEADERS })).json()).toMatchObject({ clientId: "nnshop5719", overviewState: "off" });
    expect(h.nn.autoService.status).toHaveBeenCalledWith(true, 27, "summary");
    expect(h.continuous.status).not.toHaveBeenCalled();
    expect(await (await fetch(h.base + "/srihiw/auto/status?view=summary", { headers: HEADERS })).json()).toMatchObject({ clientId: "srihiw", overviewState: "off" });
    expect(h.sriAuto.status).toHaveBeenCalledWith(true, 27, "summary");
    const summary = await fetch(h.base + "/auto/status?view=summary", { headers: { Authorization: "Bearer report-admin" } });
    expect(summary.headers.get("cache-control")).toBe("no-store");
    expect(await summary.json()).toMatchObject({ overviewState: null, canArm: false });
    expect(h.continuous.status).toHaveBeenLastCalledWith(false, 42, "summary");
    expect(await (await fetch(h.base + "/auto/status", { headers: HEADERS })).json()).not.toHaveProperty("overviewState");
    expect(h.continuous.status).toHaveBeenLastCalledWith(true, 27);
  });

  it("lets cheap multi-tab polling fill the old shared GET quota without starving scoped Auto or writes", async () => {
    const h = await start({ withContinuous: true, withSrihiwContinuous: true, withVerifiedContinuous: true });
    const clients = ["", "srihiw", "nnshop5719", "ashopbytheta", "myushop4", "bubpa_shop189", "koolkool888", "boomkan"];
    for (let tab = 0; tab < 3; tab++) for (const client of clients) {
      const summary = await fetch(h.base + (client ? `/${client}` : "") + "/auto/status?view=summary", { headers: HEADERS });
      expect(summary.status).toBe(200);
      const cap = await fetch(h.base + (client ? `/cap/${client}` : "/status"), { headers: HEADERS });
      expect(cap.status).toBe(200);
    }
    const path = "/ashopbytheta/auto/status?view=detect-live";
    expect((await fetch(h.base + path)).status).toBe(401);
    const detail = await fetch(h.base + path, { headers: HEADERS });
    expect(detail.status).toBe(200);
    expect(detail.headers.get("cache-control")).toBe("no-store");
    expect(h.shopRoom.status).toHaveBeenLastCalledWith(true, 27, "detect-live");
    expect((await h.post("/prepare", JSON.stringify(PREPARE), { ...HEADERS, Origin: "https://other.example" })).status).toBe(403);
    expect((await h.post("/prepare")).status).toBe(200);
    expect(h.service.prepare).toHaveBeenCalledTimes(1);
    expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("joins simultaneous detailed GETs only for the same scope and authority, then reads fresh", async () => {
    const h = await start({ withVerifiedContinuous: true, withSrihiwContinuous: true });
    let unblock!: () => void;
    const wait = new Promise<void>(resolve => { unblock = resolve; });
    const original = h.shopRoom.status.getMockImplementation()!;
    h.shopRoom.status.mockImplementation(async (operator, ...rest) => {
      if (operator) await wait;
      return original(operator, ...rest);
    });
    const same = () => fetch(h.base + "/ashopbytheta/auto/status?view=detect-live", { headers: HEADERS });
    const first = same();
    let second: Promise<Response> | undefined;
    try {
      await vi.waitFor(() => expect(h.shopRoom.status).toHaveBeenCalledTimes(1));
      second = same();
      await vi.waitFor(() => expect(auth.loadSessionUser).toHaveBeenCalledTimes(2));
      const differentAccount = await fetch(h.base + "/srihiw/auto/status?view=detect-live", { headers: HEADERS });
      expect(differentAccount.status).toBe(200);
      expect(h.sriAuto.status).toHaveBeenCalledWith(true, 27, "detect-live");
      const viewer = await fetch(h.base + "/ashopbytheta/auto/status?view=detect-live", { headers: { Authorization: "Bearer report-admin" } });
      expect(viewer.status).toBe(200);
      expect(h.shopRoom.status.mock.calls).toEqual([[true, 27, "detect-live"], [false, 42, "detect-live"]]);
    } finally { unblock(); await Promise.allSettled(second ? [first, second] : [first]); }
    expect((await first).status).toBe(200);
    expect((await second!).status).toBe(200);
    expect((await same()).status).toBe(200);
    expect(h.shopRoom.status.mock.calls).toEqual([[true, 27, "detect-live"], [false, 42, "detect-live"], [true, 27, "detect-live"]]);
  });

  it("opens the continuous contract only for Ppan, requires exact viewed LIVE room and never accepts a client time limit", async () => {
    const h = await start({ withContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedLiveSessionId: "90000000000002", expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, nativeAutoOff: true, noConcurrentChanges: true };
    const status = await fetch(h.base + "/auto/status", { headers: HEADERS });
    expect(await status.json()).toMatchObject({ strategy: "continuous" });
    expect((await h.post("/auto/arm", JSON.stringify({ ...payload, durationMinutes: 60 }))).status).toBe(400);
    expect((await h.post("/auto/arm", JSON.stringify({ ...payload, expectedLiveSessionId: "unknown" }))).status).toBe(400);
    expect((await h.post("/nnshop5719/auto/arm", JSON.stringify(payload))).status).toBe(400);
    expect((await h.post("/auto/arm", JSON.stringify(payload), { ...HEADERS, Origin: "https://evil.example" })).status).toBe(403);
    expect(await (await h.post("/auto/arm", JSON.stringify(payload))).json()).toMatchObject({ sessionId: ID });
    expect(h.continuous.arm).toHaveBeenCalledTimes(1);
    expect(h.continuous.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.autoService.arm).not.toHaveBeenCalled();
    expect((await h.post("/auto/stop", JSON.stringify({ sessionId: ID }))).status).toBe(200);
    expect(h.continuous.stop).toHaveBeenCalledWith(27, ID);
  });

  it("rejects malformed, non-JSON, oversized, unknown fields and caller-controlled query", async () => {
    const h = await start();
    expect((await h.post("/prepare", "{malformed")).status).toBe(400);
    expect((await h.post("/prepare", "{}", { ...HEADERS, "Content-Type": "text/plain" })).status).toBe(415);
    expect((await h.post("/prepare", JSON.stringify({ extra: "x".repeat(3000) }))).status).toBe(413);
    expect((await h.post("/prepare", JSON.stringify({ ...PREPARE, advertiserId: "arbitrary" }))).status).toBe(400);
    expect((await h.post("/prepare?campaignId=arbitrary")).status).toBe(400);
    expect((await h.post("/confirm", JSON.stringify({ ...CONFIRM, nativeAutoOff: false }))).status).toBe(400);
    expect(h.service.prepare).not.toHaveBeenCalled(); expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("accepts spend-trend only for authorized Ppan Auto arming and does not accept it on manual confirm", async () => {
    const h = await start({ withContinuous: true });
    const payload = { expectedCampaignId: PREPARE.expectedCampaignId, expectedBudgetMinor: PREPARE.expectedBudgetMinor,
      expectedPolicyRevision: 2, evidenceMode: "spend-trend" };
    expect((await h.post("/auto/arm", JSON.stringify(payload), { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect((await h.post("/srihiw/auto/arm", JSON.stringify(payload))).status).toBe(400);
    expect((await h.post("/auto/arm", JSON.stringify({ ...payload, nativeAutoOff: true }))).status).toBe(400);
    expect((await h.post("/confirm", JSON.stringify({ operationId: ID, evidenceMode: "spend-trend" }))).status).toBe(400);
    expect((await h.post("/auto/arm", JSON.stringify(payload))).status).toBe(200);
    expect(h.continuous.arm).toHaveBeenCalledTimes(1);
    expect(h.continuous.arm).toHaveBeenCalledWith(27, payload, expect.any(Function));
    expect(h.service.confirm).not.toHaveBeenCalled();
  });

  it("passes only validated fields and verifies the operator's session again at dispatch", async () => {
    const h = await start();
    const p = await h.post("/prepare");
    expect(p.status).toBe(200); expect(h.service.prepare).toHaveBeenCalledWith(27, PREPARE);
    auth.loadSessionUser.mockResolvedValueOnce({ role: "viewer" }).mockRejectedValueOnce(new AuthError(PRIVATE_ERROR));
    const c = await h.post("/confirm", JSON.stringify(CONFIRM));
    expect(await c.json()).toMatchObject({ status: "NOT_SENT" });
    expect(h.service.confirm).toHaveBeenCalledWith(27, CONFIRM, expect.any(Function));
  });

  it("sanitizes server errors, protects operation reads, and bounds requests", async () => {
    const h = await start();
    const privateRead = await fetch(h.base + "/operations/" + ID, { headers: { Authorization: "Bearer report-admin" } });
    expect(privateRead.status).toBe(403); expect(h.service.operation).not.toHaveBeenCalled();
    vi.mocked(h.service.prepare).mockRejectedValueOnce(new Error(PRIVATE_ERROR));
    const bad = await h.post("/prepare"); expect(bad.status).toBe(503); expect(await bad.text()).not.toContain(PRIVATE_ERROR);
    for (let i = 0; i < 11; i++) expect((await h.post("/prepare")).status).toBe(200);
    const limited = await h.post("/prepare"); expect(limited.status).toBe(429);
    expect(h.service.prepare).toHaveBeenCalledTimes(12);
  });
});

describe("Audited Bubpa historical UNKNOWN recovery boundary", () => {
  const PATH = "/bubpa_shop189/recover-unknown";
  const INPUT: CreatorBudgetRecoveryRequest = {
    recoveryId: ID, oldOperationId: "a47ac10b-58cc-4372-a567-0e02b2c3d479",
    oldCampaignId: "1881580307345762", newCampaignId: "1881670184981538", acknowledgedUnknown: true,
  };

  it("passes only the authenticated owner and exact acknowledgement to the configured Bubpa recovery service", async () => {
    const h = await start({ withBubpaRecovery: true, withVerifiedContinuous: true, withContinuous: true });
    const response = await h.post(PATH, JSON.stringify(INPUT));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ recoveryId: ID, clientId: "bubpa_shop189", oldCampaignId: INPUT.oldCampaignId,
      newCampaignId: INPUT.newCampaignId, status: "QUARANTINED", historicalOutcome: "OUTCOME_UNKNOWN" });
    expect(h.recoverUnknown).toHaveBeenCalledTimes(1);
    expect(h.recoverUnknown).toHaveBeenCalledWith(27, INPUT, expect.any(Function));
    expect(auth.loadSessionUser).toHaveBeenCalledTimes(3);
    for (const writer of [h.service, h.srihiwService, h.bubpaService]) {
      expect(writer.prepare).not.toHaveBeenCalled(); expect(writer.confirm).not.toHaveBeenCalled();
    }
    for (const auto of [h.autoService, h.continuous, h.bubpaRoom]) {
      expect(auto.arm).not.toHaveBeenCalled(); expect(auto.stop).not.toHaveBeenCalled();
    }
    expect(h.capEditor.update).not.toHaveBeenCalled();
  });

  it("does not accept an admin role, internal key, missing session, or foreign Origin instead of operator authority", async () => {
    const h = await start({ withBubpaRecovery: true });
    for (const headers of [{ ...HEADERS, Authorization: "" }, { ...HEADERS, Authorization: "", "X-Api-Key": "operator" }]) {
      expect((await h.post(PATH, JSON.stringify(INPUT), headers)).status).toBe(401);
    }
    expect((await h.post(PATH, JSON.stringify(INPUT), { ...HEADERS, Authorization: "Bearer report-admin" })).status).toBe(403);
    expect((await h.post(PATH, JSON.stringify(INPUT), { ...HEADERS, Origin: "https://report.whalebuddy69.com.attacker.test" })).status).toBe(403);
    expect((await h.post(PATH, JSON.stringify(INPUT), { ...HEADERS, Origin: "" })).status).toBe(403);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
  });

  it.each([
    { ownerId: 42 }, { operatorUserId: 42 }, { revision: 1 }, { advertiserId: "7632368323640115207" },
    { acknowledgedUnknown: false }, { acknowledgedUnknown: "true" }, { newCampaignId: INPUT.oldCampaignId },
    { newCampaignId: Number(INPUT.newCampaignId) }, { recoveryId: "not-a-uuid" },
  ])("rejects caller authority or malformed recovery proof %j", async changed => {
    const h = await start({ withBubpaRecovery: true });
    expect((await h.post(PATH, JSON.stringify({ ...INPUT, ...changed }))).status).toBe(400);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
  });

  it("keeps recovery off when unconfigured and never routes another scope, spelling or query to Bubpa", async () => {
    const h = await start({ withBubpaRecovery: true, extraCapConfigured: false });
    expect((await h.post(PATH, JSON.stringify(INPUT))).status).toBe(404);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
    for (const path of ["/ppan/recover-unknown", "/srihiw/recover-unknown", "/myushop4/recover-unknown", "/BUBPA_SHOP189/recover-unknown",
      "/%62ubpa_shop189/recover-unknown"]) expect((await h.post(path, JSON.stringify(INPUT))).status).toBe(404);
    expect((await h.post(`${PATH}?campaignId=other`, JSON.stringify(INPUT))).status).toBe(400);
    expect((await fetch(h.base + PATH, { headers: HEADERS })).status).toBe(404);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
  });

  it("returns disabled when the Creator exists but no recovery service was explicitly provided", async () => {
    const h = await start({ withVerifiedContinuous: true });
    const response = await h.post(PATH, JSON.stringify(INPUT));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "BUDGET_RECOVERY_DISABLED" } });
    expect(h.recoverUnknown).not.toHaveBeenCalled();
  });

  it("rechecks the current session before any recovery service work", async () => {
    const h = await start({ withBubpaRecovery: true });
    auth.loadSessionUser.mockResolvedValueOnce({ role: "viewer" }).mockRejectedValueOnce(new AuthError(PRIVATE_ERROR));
    const response = await h.post(PATH, JSON.stringify(INPUT));
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(PRIVATE_ERROR);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
  });

  it("supplies a live recheck that detects later session or operator revocation", async () => {
    const h = await start({ withBubpaRecovery: true });
    auth.loadSessionUser.mockResolvedValueOnce({ role: "viewer" }).mockResolvedValueOnce({ role: "viewer" })
      .mockRejectedValueOnce(new AuthError(PRIVATE_ERROR));
    const response = await h.post(PATH, JSON.stringify(INPUT));
    expect(response.status).toBe(403);
    expect(h.recoverUnknown).toHaveBeenCalledTimes(1);
    expect(await response.text()).not.toContain(PRIVATE_ERROR);
    h.recoverUnknown.mockImplementationOnce(async (_owner, _input, recheck) => {
      h.setOperatorIds("");
      expect(await recheck()).toBe(false);
      throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "สิทธิ์เปลี่ยนก่อนกู้คืน");
    });
    expect((await h.post(PATH, JSON.stringify(INPUT))).status).toBe(403);
    expect(h.recoverUnknown).toHaveBeenCalledTimes(2);
  });

  it("bounds JSON input and sanitizes private recovery failures", async () => {
    const h = await start({ withBubpaRecovery: true });
    expect((await h.post(PATH, "{}", { ...HEADERS, "Content-Type": "text/plain" })).status).toBe(415);
    expect((await h.post(PATH, "{malformed")).status).toBe(400);
    expect((await h.post(PATH, JSON.stringify({ ...INPUT, extra: "x".repeat(3000) }))).status).toBe(413);
    expect(h.recoverUnknown).not.toHaveBeenCalled();
    h.recoverUnknown.mockRejectedValueOnce(new Error(PRIVATE_ERROR));
    const response = await h.post(PATH, JSON.stringify(INPUT));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(PRIVATE_ERROR);
  });
});
