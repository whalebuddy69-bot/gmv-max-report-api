import express, { ErrorRequestHandler, Request, RequestHandler, Router } from "express";
import { requireAuth } from "../middleware/auth";
import { loadSessionUser, verifyToken } from "../services/auth.service";
import {
  createCreatorWebBudgetService, WEB_BUDGET_CAMPAIGN_ID, WEB_BUDGET_OPERATION_ID, WebBudgetError,
} from "../services/creatorWebBudget.service";
import { AppError } from "../utils/errors";
import { parseAutomationViewerIds } from "./automation.route";
import type { createCreatorWebCapAdapters } from "../services/creatorWebBudget.adapters";
import type { createCreatorAutoBudgetService } from "../services/creatorAutoBudget.service";
import type { createCreatorContinuousAutoBudgetService } from "../services/creatorContinuousAutoBudget.service";
import type { CreatorBudgetRecoveryRequest, CreatorBudgetRecoveryRecord } from "../services/creatorBudgetRecovery.store";
import { validMyuRecoveryReview, type MyuBudgetRecoveryView } from "../services/creatorMyuBudgetRecoveryView.service";
import type { CreatorLineHealth } from "../services/creatorLineHealth.service";
import { CREATOR_BUDGET_AUTO_STATUS_PATHS as AUTO_STATUS_PATHS, createCreatorBudgetRequestLimit } from "../services/creatorBudgetRequestLimit";
import { allowsScheduledCreatorAuto, EXTRA_CREATOR_BUDGET_SCOPE_IDS, isExtraCreatorBudgetScope, isVerifiedRoomCreator, LIVE_ROOM_SPEND_TREND,
  type ExtraCreatorBudgetScope } from "../services/creatorBudgetScope";

export const CREATOR_WEB_BUDGET_ORIGIN = "https://report.whalebuddy69.com";
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;
const safeAmount = (input: unknown): input is number => typeof input === "number" && Number.isSafeInteger(input) && input > 0;
function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}
function badInput(): never { throw new WebBudgetError("BUDGET_INPUT_INVALID", 400, "ข้อมูลคำสั่งไม่ถูกต้อง"); }

type BudgetService = ReturnType<typeof createCreatorWebBudgetService>;
type AutoService = ReturnType<typeof createCreatorAutoBudgetService>;
type ContinuousAutoService = ReturnType<typeof createCreatorContinuousAutoBudgetService>;
export type ScopedCreatorBudgetServices = Partial<Record<ExtraCreatorBudgetScope, { service: BudgetService; autoService?: AutoService; continuousAutoService?: ContinuousAutoService;
  recoverUnknown?: (ownerId: number, request: CreatorBudgetRecoveryRequest, recheck: () => Promise<boolean>) => Promise<CreatorBudgetRecoveryRecord>;
  recoveryView?: (ownerId: number) => Promise<MyuBudgetRecoveryView>;
  activeLegacy?: () => Promise<boolean> }>>;

export function createCreatorWebBudgetRouter({ viewerIds, operatorIds, service, capEditor, autoService, continuousAutoService, autoDiagnostics, lineHealth, extraScopes = {}, extraConfigured = () => true, now = Date.now }: {
  viewerIds: () => string | undefined; operatorIds: () => string | undefined;
  capEditor?: ReturnType<typeof createCreatorWebCapAdapters>; extraConfigured?: (clientId: ExtraCreatorBudgetScope) => boolean;
  extraScopes?: ScopedCreatorBudgetServices; autoService?: AutoService;
  continuousAutoService?: ReturnType<typeof createCreatorContinuousAutoBudgetService>;
  autoDiagnostics?: (ownerId: number) => Promise<unknown>;
  lineHealth?: () => Promise<CreatorLineHealth>;
  service: BudgetService; now?: () => number;
}) {
  const router = Router({ caseSensitive: true, strict: true });
  const allowRequest = createCreatorBudgetRequestLimit();
  const detailInFlight = new Map<string, Promise<unknown>>();
  const canOperate = (id: number) => parseAutomationViewerIds(viewerIds()).has(id) && parseAutomationViewerIds(operatorIds()).has(id);
  async function recheck(req: Request, id: number): Promise<boolean> {
    try {
      const header = req.header("authorization") ?? "";
      const [scheme, token] = header.split(" ");
      if (scheme?.toLowerCase() !== "bearer" || !token || !canOperate(id)) return false;
      const payload = verifyToken(token);
      if (payload.sub !== id) return false;
      await loadSessionUser(payload);
      return canOperate(id);
    } catch { return false; }
  }
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store").vary("Authorization").vary("Origin");
    const query = req.originalUrl.indexOf("?");
    if (query >= 0 && !(req.method === "GET" && AUTO_STATUS_PATHS.includes(req.path) &&
      ["?view=summary", "?view=detect-live"].includes(req.originalUrl.slice(query)))) {
      res.status(400).json({ error: { code: "BUDGET_FIXED_SCOPE", message: "ไม่รองรับ query สำหรับคำสั่งงบ" } }); return;
    }
    if (req.method === "POST" && req.header("origin") !== CREATOR_WEB_BUDGET_ORIGIN) {
      res.status(403).json({ error: { code: "BUDGET_ORIGIN_DENIED", message: "คำสั่งนี้ใช้ได้จากหน้า Automation เท่านั้น" } }); return;
    }
    next();
  });
  router.use(requireAuth);
  router.use((req, res, next) => {
    const owner = req.user?.sub;
    const viewers = parseAutomationViewerIds(viewerIds());
    if (owner === undefined || !viewers.has(owner)) {
      res.status(403).json({ error: { code: "AUTOMATION_ACCESS_DENIED", message: "บัญชีนี้ยังไม่ได้รับสิทธิ์ Automation" } }); return;
    }
    const query = req.originalUrl.indexOf("?");
    if (!allowRequest(owner, viewers, req.method, req.path, query < 0 ? "" : req.originalUrl.slice(query), now())) {
      res.set("Retry-After", "60").status(429).json({ error: { code: "BUDGET_RATE_LIMITED", message: "รอสักครู่ก่อนทำรายการใหม่" } }); return;
    }
    next();
  });
  const onlyOperator: RequestHandler = (req, res, next) => {
    if (req.user && canOperate(req.user.sub)) { next(); return; }
    res.status(403).json({ error: { code: "BUDGET_OPERATOR_DENIED", message: "บัญชีนี้ยังไม่ได้รับสิทธิ์สั่งงบ" } });
  };
  const onlyJson: RequestHandler = (req, res, next) => {
    const type = req.header("content-type") ?? "", encoding = req.header("content-encoding");
    if (!JSON_TYPE.test(type) || (encoding !== undefined && encoding.toLowerCase() !== "identity")) {
      res.status(415).json({ error: { code: "BUDGET_JSON_REQUIRED", message: "ต้องส่งข้อมูล JSON" } }); return;
    }
    next();
  };
  const json = express.json({ limit: 2048, strict: true, inflate: false });
  const handle = (fn: (req: Request, ownerId: number) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    try { res.json(await fn(req, req.user!.sub)); } catch (error) { next(error); }
  };
  const get: RequestHandler = (req, res, next) => {
    if (req.method === "GET") { next(); return; }
    res.set("Allow", "GET").status(405).json({ error: { code: "BUDGET_METHOD_DENIED", message: "ไม่รองรับวิธีเรียกนี้" } });
  };
  const scopedPaths = (path: string) => [path, ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => `/${id}${path}`)];
  const configuredExtra = (id: ExtraCreatorBudgetScope) => extraConfigured(id) && Object.prototype.hasOwnProperty.call(extraScopes, id) ? extraScopes[id] : undefined;
  const firstSegment = (req: Request) => req.path.split("/")[1];
  function serviceFor(req: Request) {
    const id = firstSegment(req);
    if (!isExtraCreatorBudgetScope(id)) return service;
    const scoped = configuredExtra(id);
    if (!scoped) throw new WebBudgetError("BUDGET_ROUTE_NOT_FOUND", 404, "ไม่พบหน้าคำสั่งนี้");
    return scoped.service;
  }
  router.get(scopedPaths("/status"), get, handle((req, id) => serviceFor(req).status(canOperate(id))));
  router.get("/line-health", get, onlyOperator, handle(async (req, id) => {
    if (!lineHealth) throw new WebBudgetError("LINE_HEALTH_UNAVAILABLE", 503, "ยังตรวจสถานะ LINE ไม่ได้");
    const health = await lineHealth();
    if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "สิทธิ์ตรวจสถานะ LINE เปลี่ยนแล้ว");
    return health;
  }));
  router.get("/myushop4/recovery/status", get, onlyOperator, handle(async (req, id) => {
    const read = configuredExtra("myushop4")?.recoveryView;
    if (!read || !await recheck(req, id)) throw new WebBudgetError("BUDGET_RECOVERY_DISABLED", 403, "ยังตรวจทางกู้คืนไม่ได้");
    const state = await read(id);
    if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "สิทธิ์ตรวจสถานะเปลี่ยนแล้ว");
    return state;
  }));
  router.post(["/bubpa_shop189/recover-unknown", "/myushop4/recover-unknown"], onlyOperator, onlyJson, json, handle(async (req, id) => {
    const value: unknown = req.body;
    if (!fields(value, ["recoveryId", "oldOperationId", "oldCampaignId", "newCampaignId", "acknowledgedUnknown"]) ||
      typeof value.recoveryId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.recoveryId) ||
      typeof value.oldOperationId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.oldOperationId) ||
      typeof value.oldCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.oldCampaignId) ||
      typeof value.newCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.newCampaignId) ||
      value.oldCampaignId === value.newCampaignId || value.acknowledgedUnknown !== true) badInput();
    const client = req.path === "/myushop4/recover-unknown" ? "myushop4" : "bubpa_shop189";
    const recover = configuredExtra(client)?.recoverUnknown;
    if (!recover) throw new WebBudgetError("BUDGET_RECOVERY_DISABLED", 404, "ยังไม่ได้เปิดการกู้คืนสำหรับบัญชีนี้");
    if (client === "myushop4" && !validMyuRecoveryReview(value as unknown as CreatorBudgetRecoveryRequest)) badInput();
    if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "ยังยืนยันสิทธิ์กู้คืนไม่ได้");
    const result = await recover(id, value as unknown as CreatorBudgetRecoveryRequest, () => recheck(req, id));
    return { recoveryId: result.recoveryId, clientId: result.clientId, oldCampaignId: result.oldCampaignId,
      newCampaignId: result.newCampaignId, status: result.status, historicalOutcome: result.historicalOutcome };
  }));
  router.get(scopedPaths("/operations/:operationId"), get, onlyOperator, handle((req, id) => {
    if (typeof req.params.operationId !== "string" || !WEB_BUDGET_OPERATION_ID.test(req.params.operationId)) badInput();
    return serviceFor(req).operation(id, req.params.operationId);
  }));
  router.post(scopedPaths("/prepare"), onlyOperator, onlyJson, json, handle((req, id) => {
    const value: unknown = req.body;
    if (!fields(value, ["expectedCampaignId", "expectedBudgetMinor", "targetBudgetMinor"])
      || typeof value.expectedCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.expectedCampaignId)
      || !safeAmount(value.expectedBudgetMinor) || !safeAmount(value.targetBudgetMinor)) badInput();
    return serviceFor(req).prepare(id, { expectedCampaignId: value.expectedCampaignId, expectedBudgetMinor: value.expectedBudgetMinor,
      targetBudgetMinor: value.targetBudgetMinor });
  }));
  router.post(scopedPaths("/confirm"), onlyOperator, onlyJson, json, handle((req, id) => {
    const value: unknown = req.body;
    if (!fields(value, ["operationId", "nativeAutoOff", "noConcurrentChanges"])
      || typeof value.operationId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.operationId)
      || value.nativeAutoOff !== true || value.noConcurrentChanges !== true) badInput();
    return serviceFor(req).confirm(id, { operationId: value.operationId, nativeAutoOff: true, noConcurrentChanges: true }, () => recheck(req, id));
  }));
  function autoFor(req: Request) {
    const id = firstSegment(req);
    const scoped = isExtraCreatorBudgetScope(id) ? configuredExtra(id)?.autoService : autoService;
    if (!scoped) throw new WebBudgetError("AUTO_BUDGET_NOT_CONFIGURED", 404, "ยังไม่ได้ตั้งค่า Auto สำหรับ Creator นี้");
    return scoped;
  }
  const continuousFor = (req: Request) => {
    const id = firstSegment(req);
    return isExtraCreatorBudgetScope(id) ? configuredExtra(id)?.continuousAutoService : continuousAutoService;
  };
  router.get("/auto/diagnostics", get, onlyOperator, handle((_req, id) => {
    if (!autoDiagnostics) throw new WebBudgetError("AUTO_DIAGNOSTICS_UNAVAILABLE", 503, "สถานะรอบตรวจยังไม่พร้อม");
    return autoDiagnostics(id);
  }));
  router.get(AUTO_STATUS_PATHS, get, handle(async (req, id) => {
    const selected = firstSegment(req);
    const legacyInUse = selected === "nnshop5719" && await configuredExtra(selected)?.activeLegacy?.();
    const continuous = legacyInUse ? undefined : continuousFor(req);
    const operator = canOperate(id);
    if (req.query.view !== "detect-live") {
      const auto = continuous ?? autoFor(req);
      return req.originalUrl.includes("?") ? auto.status(operator, id, "summary") : auto.status(operator, id);
    }
    // Identical simultaneous reads may share work after each request passes
    // auth and quotas. Never retain a result or use this for an arm/write.
    // NN can switch between exact concurrent and legacy readers independently.
    const key = `${id}:${req.path}:${operator}:${!!continuous}`;
    const existing = detailInFlight.get(key);
    if (existing) return existing;
    const pending = (continuous ? continuous.status(operator, id, "detect-live") : autoFor(req).status(operator, id))
      .finally(() => { detailInFlight.delete(key); });
    detailInFlight.set(key, pending);
    return pending;
  }));
  router.post(scopedPaths("/auto/arm"), onlyOperator, onlyJson, json, handle((req, id) => {
    const value: unknown = req.body;
    const continuous = continuousFor(req);
    const base = ["expectedCampaignId", "expectedBudgetMinor", "expectedPolicyRevision"];
    if (isVerifiedRoomCreator(firstSegment(req)) && !continuous) {
      throw new WebBudgetError("AUTO_BUDGET_NOT_CONFIGURED", 404, "ยังไม่ได้ตั้งค่า Auto สำหรับ Creator นี้");
    }
    const roomFields = [...base, "expectedLiveSessionId", "nativeAutoOff", "noConcurrentChanges", "evidenceMode"];
    const detectFields = [...roomFields, "autoDetectLive"];
    const recoveryFields = [...detectFields, "allowExhaustedRecovery"];
    const followCampaigns = fields(value, [...recoveryFields, "keepAutoAcrossRooms", "followCampaigns"]) &&
      value.followCampaigns === true && value.keepAutoAcrossRooms === true && value.autoDetectLive === true && value.allowExhaustedRecovery === true;
    const persistentWithRecovery = followCampaigns || fields(value, [...recoveryFields, "keepAutoAcrossRooms"]) &&
      value.keepAutoAcrossRooms === true && value.autoDetectLive === true && value.allowExhaustedRecovery === true;
    const keepAutoAcrossRooms = persistentWithRecovery || fields(value, [...detectFields, "keepAutoAcrossRooms"]) &&
      value.keepAutoAcrossRooms === true && value.autoDetectLive === true;
    const exhaustedRecovery = persistentWithRecovery || fields(value, recoveryFields) &&
      value.autoDetectLive === true && value.allowExhaustedRecovery === true;
    const newDetection = keepAutoAcrossRooms || exhaustedRecovery || fields(value, detectFields) && value.autoDetectLive === true;
    const roomInput = fields(value, roomFields) || newDetection;
    if (continuous && (isVerifiedRoomCreator(firstSegment(req)) || firstSegment(req) === "nnshop5719" ||
      roomInput && value.evidenceMode === LIVE_ROOM_SPEND_TREND)) {
      if (!roomInput ||
        value.evidenceMode !== LIVE_ROOM_SPEND_TREND || value.nativeAutoOff !== true || value.noConcurrentChanges !== true ||
        typeof value.expectedCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.expectedCampaignId) ||
        !(typeof value.expectedLiveSessionId === "string" && WEB_BUDGET_CAMPAIGN_ID.test(value.expectedLiveSessionId) ||
          value.expectedLiveSessionId === null && (firstSegment(req) === "auto" || allowsScheduledCreatorAuto(firstSegment(req)))) ||
        !safeAmount(value.expectedBudgetMinor) || !safeAmount(value.expectedPolicyRevision)) badInput();
      return continuous.arm(id, { expectedCampaignId: value.expectedCampaignId, expectedLiveSessionId: value.expectedLiveSessionId,
        expectedBudgetMinor: value.expectedBudgetMinor, expectedPolicyRevision: value.expectedPolicyRevision,
        evidenceMode: LIVE_ROOM_SPEND_TREND, nativeAutoOff: true, noConcurrentChanges: true,
        ...(newDetection ? { autoDetectLive: true as const } : {}),
        ...(exhaustedRecovery ? { allowExhaustedRecovery: true as const } : {}),
        ...(keepAutoAcrossRooms ? { keepAutoAcrossRooms: true as const } : {}),
        ...(followCampaigns ? { followCampaigns: true as const } : {}) }, () => recheck(req, id));
    }
    if (continuous && !isVerifiedRoomCreator(firstSegment(req)) && fields(value, [...base, "evidenceMode"]) && value.evidenceMode === "spend-trend") {
      if (typeof value.expectedCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.expectedCampaignId)
        || !safeAmount(value.expectedBudgetMinor) || !safeAmount(value.expectedPolicyRevision)) badInput();
      return continuous.arm(id, { expectedCampaignId: value.expectedCampaignId, expectedBudgetMinor: value.expectedBudgetMinor,
        expectedPolicyRevision: value.expectedPolicyRevision, evidenceMode: "spend-trend" }, () => recheck(req, id));
    }
    if (continuous && firstSegment(req) === "srihiw") badInput();
    const exact = [...base, "nativeAutoOff", "noConcurrentChanges"];
    if (!fields(value, continuous ? [...exact, "expectedLiveSessionId"] : [...exact, "durationMinutes"])
      || typeof value.expectedCampaignId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.expectedCampaignId)
      || !safeAmount(value.expectedBudgetMinor) || !safeAmount(value.expectedPolicyRevision)
      || value.nativeAutoOff !== true || value.noConcurrentChanges !== true) badInput();
    const input = { expectedCampaignId: value.expectedCampaignId, expectedBudgetMinor: value.expectedBudgetMinor,
      expectedPolicyRevision: value.expectedPolicyRevision, nativeAutoOff: true as const, noConcurrentChanges: true as const };
    if (continuous) {
      if (typeof value.expectedLiveSessionId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(value.expectedLiveSessionId)) badInput();
      return continuous.arm(id, { ...input, expectedLiveSessionId: value.expectedLiveSessionId }, () => recheck(req, id));
    }
    if (!safeAmount(value.durationMinutes)) badInput();
    return autoFor(req).arm(id, { ...input, durationMinutes: value.durationMinutes }, () => recheck(req, id));
  }));
  router.post(scopedPaths("/auto/follow"), onlyOperator, onlyJson, json, handle(async (req, id) => {
    const value: unknown = req.body, continuous = continuousFor(req);
    if (!fields(value, ["sessionId", "acknowledgedCampaignFollow"]) ||
      typeof value.sessionId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.sessionId) ||
      value.acknowledgedCampaignFollow !== true) badInput();
    if (!continuous) throw new WebBudgetError("AUTO_BUDGET_NOT_CONFIGURED", 404, "ยังไม่ได้ตั้งค่า Auto สำหรับ Creator นี้");
    if (firstSegment(req) === "nnshop5719" && await configuredExtra("nnshop5719")?.activeLegacy?.()) {
      throw new WebBudgetError("AUTO_BUDGET_NOT_READY", 409, "ยังมีรอบ Auto เดิมที่ต้องตรวจสอบ");
    }
    if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "บัญชีนี้ยังไม่ได้รับสิทธิ์สั่งงบ");
    return continuous.enableCampaignFollow(id, value.sessionId, () => recheck(req, id));
  }));
  router.post(scopedPaths("/auto/stop"), onlyOperator, onlyJson, json, handle(async (req, id) => {
    const value: unknown = req.body;
    const continuous = continuousFor(req);
    if (continuous && fields(value, ["sessionId"])) {
      if (typeof value.sessionId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.sessionId)) badInput();
      if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "บัญชีนี้ยังไม่ได้รับสิทธิ์สั่งงบ");
      return continuous.stop(id, value.sessionId);
    }
    if (!fields(value, ["grantId"]) || typeof value.grantId !== "string" || !WEB_BUDGET_OPERATION_ID.test(value.grantId)) badInput();
    if (!await recheck(req, id)) throw new WebBudgetError("BUDGET_OPERATOR_DENIED", 403, "บัญชีนี้ยังไม่ได้รับสิทธิ์สั่งงบ");
    return autoFor(req).stop(id, value.grantId);
  }));
  const extraCapPaths = EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => `/cap/${id}`);
  const capPaths = ["/cap", ...extraCapPaths];
  const capMissing = () => new WebBudgetError("CAP_NOT_CONFIGURED", 404, "ไม่พบการตั้งเพดานของ Creator นี้");
  function extraCapClient(req: Request) {
    const id = req.path.split("/")[2];
    if (!isExtraCreatorBudgetScope(id) || !configuredExtra(id)) throw capMissing();
    return id;
  }
  router.get(extraCapPaths, get, handle(async (req, id) => {
    if (!capEditor) throw capMissing();
    const clientId = extraCapClient(req);
    const state = await capEditor.status(clientId);
    return { clientId, cap: state.cap, capEditAllowed: canOperate(id) && state.capEditAllowed };
  }));
  router.post(capPaths, onlyOperator, onlyJson, json, handle((req, id) => {
    const clientId = req.path === "/cap" ? "punpan_020" : extraCapClient(req);
    if (!capEditor) throw capMissing();
    const value: unknown = req.body;
    if (!fields(value, ["expectedRevision", "capMinor"]) || typeof value.expectedRevision !== "number" ||
      !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < (clientId === "punpan_020" ? 1 : 0) ||
      !safeAmount(value.capMinor)) badInput();
    return capEditor.update(clientId, id, value.expectedRevision, value.capMinor, () => recheck(req, id));
  }));
  router.all(capPaths, (req, res) => {
    res.set("Allow", req.path === "/cap" ? "POST" : "GET, POST")
      .status(405).json({ error: { code: "BUDGET_METHOD_DENIED", message: "ไม่รองรับวิธีเรียกนี้" } });
  });
  router.all(["/status", "/operations/:operationId", "/prepare", "/confirm", "/auto/status", "/auto/arm", "/auto/stop", "/auto/follow"].flatMap(scopedPaths), (req, res) => {
    res.set("Allow", /\/(?:prepare|confirm|arm|stop|follow)$/.test(req.path) ? "POST" : "GET")
      .status(405).json({ error: { code: "BUDGET_METHOD_DENIED", message: "ไม่รองรับวิธีเรียกนี้" } });
  });
  router.use((_req, res) => res.status(404).json({ error: { code: "BUDGET_ROUTE_NOT_FOUND", message: "ไม่พบหน้าคำสั่งนี้" } }));
  const safeError: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    if (error instanceof WebBudgetError) { res.status(error.httpStatus).json({ error: { code: error.code, message: error.message } }); return; }
    if (error instanceof AppError && error.httpStatus === 401) {
      res.status(401).json({ error: { code: "AUTH_FAILED", message: "กรุณาเข้าสู่ระบบใหม่" } }); return;
    }
    if (error?.type === "entity.parse.failed" || error?.status === 400) {
      res.status(400).json({ error: { code: "BUDGET_INPUT_INVALID", message: "ข้อมูลคำสั่งไม่ถูกต้อง" } }); return;
    }
    if (error?.type === "entity.too.large") {
      res.status(413).json({ error: { code: "BUDGET_BODY_TOO_LARGE", message: "ข้อมูลคำสั่งใหญ่เกินไป" } }); return;
    }
    res.status(503).json({ error: { code: "BUDGET_WORKFLOW_UNAVAILABLE", message: "ยังยืนยันสถานะรายการไม่ได้ กรุณาตรวจสอบก่อนส่งใหม่" } });
  };
  router.use(safeError);
  return router;
}
