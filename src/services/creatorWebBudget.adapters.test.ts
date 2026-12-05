import { describe, expect, it, vi } from "vitest";
import { CREATOR_BINDING } from "./creatorRead.service";
import type { AutomationVerifiedCreatorBinding } from "./creatorAutomationRegistry.service";
import { createCreatorWebBudgetAdapters, createCreatorWebCapAdapters, quarantineBubpaUnknownLease, queueCreatorAutoCheckFailureAlert } from "./creatorWebBudget.adapters";
import type { WebAutoBudgetProof, WebBudgetContext, WebBudgetSource } from "./creatorWebBudget.service";
import { configuredCreatorAutoBudgetMode, configuredCreatorWebBudgetMode, configuredPpanSpendTrendLive, creatorBudgetPolicyPath,
  LIVE_ROOM_SPEND_TREND, type CreatorBudgetScope } from "./creatorBudgetScope";

const NOW = "2025-03-15T09:00:00.000Z", TODAY = "2025-03-15", CAMPAIGN = "1234567890123456";
const OTHER_CAMPAIGN = "1234567890123457", MISSING_CAMPAIGN = "1234567890123458";
const ROOM = "1234567890123459";
const OP = "5035df00-1801-4d02-8051-01affbbefdc9", KEY = "p".repeat(43), TOKEN = "synthetic-tiktok-adapter-key";
const LEASE_END = "2025-03-15T09:00:55.000Z";
const policy = { schemaVersion: 1, clientId: "punpan_020", revision: 4, campaignCapMinor: 600_000,
  clientDailyCapMinor: 700_000, readAt: NOW, locked: false };
const SRIHIW = { clientId: "srihiw", advertiserId: "1234567890198765", tiktokAccountId: "1234567890198766",
  identityId: "synthetic-srihiw-identity", identityType: "BC_AUTH_TT" as const, identityAuthorizedBcId: "1234567890198767" };
const dailyRow = (campaignId: string, cost: unknown = "0.00", dimensions = {}) => ({
  dimensions: { campaign_id: campaignId, stat_time_day: `${TODAY} 00:00:00`, store_id: "0", ...dimensions }, metrics: { cost },
});
const pageInfo = (count: number, page = 1, pages = 1) => ({ page, total_page: pages, total_number: count });
const SCHEDULED_SCOPES = [["punpan_020", {}], ["srihiw", { extra: true }], ["nnshop5719", { extraClient: "nnshop5719" }],
  ["ashopbytheta", { extraClient: "ashopbytheta" }], ["myushop4", { extraClient: "myushop4" }],
  ["bubpa_shop189", { extraClient: "bubpa_shop189" }], ["koolkool888", { extraClient: "koolkool888" }], ["boomkan", { extraClient: "boomkan" }],
  ["luckyandrich59", { extraClient: "luckyandrich59" }], ["allmars77", { extraClient: "allmars77" }]] as const;

describe("read-only proof of a later replacement Creator campaign", () => {
  const oldId = CAMPAIGN, nextId = OTHER_CAMPAIGN;
  const exactSrihiw = { ...SRIHIW, advertiserId: "7603349337834192912", tiktokAccountId: "7575733903139373057" };
  function proof({ oldState = "DISABLE", oldEnd, listPatch, oldPatch, nextPatch, readEnabled = true, extraBinding }: {
    oldState?: string; oldEnd?: string; listPatch?: (rows: Record<string, unknown>[]) => unknown[];
    oldPatch?: Record<string, unknown>; nextPatch?: Record<string, unknown>; readEnabled?: boolean;
    extraBinding?: AutomationVerifiedCreatorBinding;
  } = {}) {
    const binding = extraBinding ?? CREATOR_BINDING;
    const old = { advertiser_id: binding.advertiserId, campaign_id: oldId, operation_status: oldState,
      create_time: "2025-03-14 00:00:00", modify_time: "2025-03-15 08:55:00" };
    const next = { ...old, campaign_id: nextId, operation_status: "ENABLE", create_time: "2025-03-15 08:56:00",
      modify_time: "2025-03-15 08:56:00" };
    const detail = (x: typeof old) => ({ ...x, shopping_ads_type: "LIVE", store_id: "0", store_authorized_bc_id: "0",
      identity_list: [{ identity_id: binding.identityId, identity_type: binding.identityType, identity_authorized_bc_id: binding.identityAuthorizedBcId }],
      schedule_type: "SCHEDULE_START_END", schedule_start_time: "2025-03-14 01:00:00", schedule_end_time: oldEnd ?? "2025-03-16 00:00:00" });
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input));
      expect(init?.method).toBe("GET"); expect(init?.body).toBeUndefined(); expect(init?.redirect).toBe("error");
      expect(url.origin).toBe("https://business-api.tiktok.com");
      expect(url.searchParams.get("advertiser_id")).toBe(binding.advertiserId);
      if (url.pathname.endsWith("/gmv_max/campaign/get/")) {
        expect(JSON.parse(url.searchParams.get("filtering")!)).toEqual({ gmv_max_promotion_types: ["LIVE_GMV_MAX"], campaign_ids: [oldId, nextId] });
        expect(JSON.parse(url.searchParams.get("fields")!)).toContain("create_time");
        return Response.json({ code: 0, data: { list: listPatch ? listPatch([old, next]) : [old, next], page_info: pageInfo(2) } });
      }
      const id = url.searchParams.get("campaign_id");
      expect([oldId, nextId]).toContain(id);
      return Response.json({ code: 0, data: id === oldId ? { ...detail(old), ...oldPatch } : { ...detail(next), ...nextPatch } });
    });
    const adapter = createCreatorWebBudgetAdapters({ loadToken: async () => TOKEN, fetchImpl: request, extraBinding,
      env: { CREATOR_READ_ENABLED: String(readEnabled) }, now: () => new Date(NOW) });
    return { read: () => adapter.isPreviousCampaignInactive!(oldId, nextId), request, adapter };
  }
  it.each(["DISABLE", "DELETE"])("accepts a later exact candidate when the prior exact campaign is %s", async oldState => {
    const h = proof({ oldState });
    await expect(h.read()).resolves.toBe(true);
    expect(h.request).toHaveBeenCalledTimes(3);
  });
  it("allows only a proven elapsed fixed schedule when the old switch remains enabled", async () => {
    await expect(proof({ oldState: "ENABLE", oldEnd: "2025-03-15 08:59:00" }).read()).resolves.toBe(true);
    await expect(proof({ oldState: "ENABLE", oldEnd: "2025-03-15 09:00:01" }).read()).resolves.toBe(false);
    await expect(proof({ oldState: "ENABLE", oldEnd: "2025-03-15 08:59:00", oldPatch: { schedule_type: "SCHEDULE_FROM_NOW" } }).read()).resolves.toBe(false);
    await expect(proof({ oldState: "ENABLE", oldEnd: "" }).read()).resolves.toBeNull();
  });
  it.each(["FROM_NOW", "SCHEDULE_FROM_NOW"])("accepts a verified elapsed %s end only for the exact Srihiw binding", async schedule_type => {
    const observe = (extraBinding: AutomationVerifiedCreatorBinding, end: unknown, oldPatch = {}) => proof({
      extraBinding, oldState: "ENABLE", oldPatch: { schedule_type, schedule_end_time: end, ...oldPatch },
    }).read();
    const elapsed = "2025-03-15 08:59:00";
    await expect(observe(exactSrihiw, elapsed)).resolves.toBe(true);
    await expect(observe(exactSrihiw, "2025-03-15 09:00:01")).resolves.toBe(false);
    await expect(observe(exactSrihiw, null)).resolves.toBe(false);
    await expect(observe(exactSrihiw, "2025-02-30 08:59:00")).resolves.toBeNull();
    await expect(observe(exactSrihiw, elapsed, { tiktok_account_id: SRIHIW.tiktokAccountId })).resolves.toBeNull();
    await expect(observe({ ...exactSrihiw, advertiserId: SRIHIW.advertiserId }, elapsed)).resolves.toBe(false);
    await expect(observe({ ...exactSrihiw, tiktokAccountId: SRIHIW.tiktokAccountId }, elapsed)).resolves.toBe(false);
    await expect(observe({ ...exactSrihiw, clientId: "nnshop5719" }, elapsed)).resolves.toBe(false);
  });
  it.each([
    { listPatch: (r: Record<string, unknown>[]) => [r[1]] },
    { listPatch: (r: Record<string, unknown>[]) => [r[1], r[1]] },
    { listPatch: (r: Record<string, unknown>[]) => [r[0], { ...r[1], create_time: undefined }] },
    { listPatch: (r: Record<string, unknown>[]) => [r[0], { ...r[1], advertiser_id: OTHER_CAMPAIGN }] },
    { oldPatch: { operation_status: "ENABLE" } },
    { oldPatch: { modify_time: "2025-03-15 08:59:00" } },
    { nextPatch: { store_id: OTHER_CAMPAIGN } },
    { nextPatch: { tiktok_account_id: OTHER_CAMPAIGN } },
    { nextPatch: { identity_list: [{ identity_id: "some-other-creator" }] } },
  ])("fails closed with ambiguous or conflicting pair evidence %#", async input => {
    await expect(proof(input).read()).resolves.toBeNull();
  });
  it("distinguishes an existing older campaign from a failed TikTok read", async () => {
    const old = proof({ listPatch: r => [r[0], { ...r[1], create_time: r[0].create_time }] });
    await expect(old.read()).resolves.toBe(false);
    const unavailable = proof();
    unavailable.request.mockRejectedValueOnce(new Error("transport unavailable"));
    await expect(unavailable.read()).resolves.toBeNull();
  });
  it("does not probe disabled scopes or same-campaign moves", async () => {
    const h = proof({ readEnabled: false });
    await expect(h.read()).resolves.toBeNull(); expect(h.request).not.toHaveBeenCalled();
    const open = proof();
    await expect(open.adapter.isPreviousCampaignInactive!(oldId, oldId)).resolves.toBe(false);
    expect(open.request).not.toHaveBeenCalled();
  });
});

describe("Auto failed-check LINE handoff", () => {
  const event = { incidentId: OP, advertiserName: "บัญชีโฆษณา Kool", tiktokUsername: "koolkool888" };
  const env = { CREATOR_WEB_POLICY_BRIDGE_KEY: KEY };
  it("sends exactly the names and the incident to the scoped Render bridge", async () => {
    const request = (async (url, init) => {
      expect(String(url)).toBe("https://whale-buddy-ads-control-plane.onrender.com/internal/automation/koolkool888/policy/check-failure-alert");
      expect(init?.method).toBe("POST"); expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("x-creator-web-key")).toBe(KEY);
      expect(JSON.parse(String(init?.body))).toEqual({ ...event, failedChecks: 10 });
      return Response.json({ schemaVersion: 1, clientId: "koolkool888", incidentId: OP, status: "PENDING" });
    }) satisfies typeof fetch;
    await expect(queueCreatorAutoCheckFailureAlert("koolkool888", event, request, env)).resolves.toBeUndefined();
  });
  it("does not acknowledge another incident/scope or a rejected notification", async () => {
    const result = { schemaVersion: 1, clientId: "koolkool888", incidentId: OP, status: "PENDING" };
    for (const data of [{ ...result, clientId: "myushop4" }, { ...result, incidentId: CAMPAIGN }, { ...result, status: "UNKNOWN" }]) {
      await expect(queueCreatorAutoCheckFailureAlert("koolkool888", event, async () => Response.json(data), env)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
    }
    await expect(queueCreatorAutoCheckFailureAlert("koolkool888", event, async () => Response.json(result, { status: 409 }), env)).rejects.toThrow();
  });
});

function harness(options: { mode?: string; competing?: boolean; nativeUnknown?: boolean; spendTrend?: boolean; sriTrend?: boolean; legacy?: boolean; policyKey?: string;
  providerResult?: "unknown" | "reject" | "roi-drift" | "reject-with-drift"; readAt?: string;
  extra?: boolean; extraLive?: boolean; extraClient?: "nnshop5719" | "ashopbytheta" | "myushop4" | "bubpa_shop189" | "koolkool888" | "boomkan" | "luckyandrich59" | "allmars77"; wrongProviderScope?: boolean;
  targetAbsent?: boolean; integrated?: Record<string, unknown>; daily?: (page: number) => unknown; currency?: string;
  campaignInfo?: Record<string, unknown>; campaignList?: Record<string, unknown>; listedStatus?: string; secondaryStatus?: unknown; timezone?: string;
  expectedLeaseBudget?: WebAutoBudgetProof;
  scheduledLive?: boolean; room?: "ONGOING" | "END"; detectRoom?: boolean; roomCost?: string | null;
  identityLive?: "ongoing" | "ended" | "missing"; now?: () => Date;
  readbackInfo?: (data: Record<string, unknown>, read: number) => Record<string, unknown>;
  readbackList?: (data: Record<string, unknown>, read: number) => Record<string, unknown>;
  providerResponse?: () => Response; sleep?: (ms: number) => Promise<void>;
  cancelLocked?: boolean; cancelReply?: Record<string, unknown>; expectedCancelCampaign?: string } = {}) {
  const calls: { host: string; path: string; method: string }[] = [];
  const queries: { path: string; query: Record<string, string> }[] = [];
  const extra = options.extraClient ? { ...SRIHIW, clientId: options.extraClient,
    advertiserId: options.extraClient === "nnshop5719" ? "1234567890198768" : "1234567890198769",
    identityId: `synthetic-${options.extraClient}-identity` } : options.extra ? SRIHIW : undefined;
  const binding = extra ?? CREATOR_BINDING;
  const scheduledEnv = !options.scheduledLive ? {} : extra ? { CREATOR_AUTO_BUDGET_LIVE_ENABLED: "true",
    [`CREATOR_AUTO_BUDGET_${extra.clientId.toUpperCase()}_MODE`]: "live", [`CREATOR_AUTO_BUDGET_${extra.clientId.toUpperCase()}_LIVE_ENABLED`]: "true" } :
    { CREATOR_AUTO_BUDGET_LIVE_ENABLED: "true", CREATOR_AUTO_BUDGET_MODE: "live", CREATOR_AUTO_BUDGET_PPAN_CONTINUOUS_LIVE_ENABLED: "true" };
  let budget = 2800, roi = 15, stamp = "2025-03-15 08:55:00", spend = "2100.09", otherSpend = "20.00", secondaryStatus = options.secondaryStatus;
  let detailSecondaryStatus: unknown;
  let postCount = 0, readbackInfoCount = 0, readbackListCount = 0;
  const readback = (data: Record<string, unknown>, kind: "info" | "list") => {
    if (!postCount) return data;
    if (kind === "info") { readbackInfoCount++; return options.readbackInfo?.(data, readbackInfoCount) ?? data; }
    readbackListCount++;
    return options.readbackList?.(data, readbackListCount) ?? data;
  };
  let daily = options.daily ?? (() => ({ page_info: pageInfo(2), list: [dailyRow(CAMPAIGN), dailyRow(MISSING_CAMPAIGN, 0)] }));
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ host: url.host, path: url.pathname, method });
    queries.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
    expect(init?.redirect).toBe("error");
    if (url.host === "whale-buddy-ads-control-plane.onrender.com") {
      expect(headers.get("x-creator-web-key")).toBe(KEY);
      expect(headers.get("access-token")).toBeNull();
      expect(url.pathname).toContain(extra ? `/${extra.clientId}/policy` : "/ppan/policy");
      const reply = { ...policy, ...(extra ? { clientId: extra.clientId, configured: true } : {}), readAt: options.readAt ?? NOW };
      if (url.pathname.endsWith("/lease")) {
        expect(JSON.parse(String(init?.body))).toEqual({ operationId: OP, revision: 4,
          ...(options.expectedLeaseBudget ? { autoBudget: options.expectedLeaseBudget } : {}) });
        return Response.json({ ...reply, locked: true, operationId: OP, expiresAt: LEASE_END });
      }
      if (url.pathname.endsWith("/finish")) {
        expect(JSON.parse(String(init?.body))).toEqual({ operationId: OP, outcome: "NOT_SENT" });
        return Response.json({ schemaVersion: 1, operationId: OP, outcome: "NOT_SENT", locked: false });
      }
      if (url.pathname.endsWith("/cancel-not-sent")) {
        expect(JSON.parse(String(init?.body))).toEqual({ operationId: OP, revision: 4, providerNotSent: true,
          ...(options.expectedCancelCampaign !== undefined ? { campaignId: options.expectedCancelCampaign } : {}) });
        return Response.json(options.cancelReply ?? { schemaVersion: 1, clientId: extra?.clientId ?? "punpan_020", operationId: OP,
          status: "NOT_SENT", acquireCancelled: true, locked: options.cancelLocked ?? false });
      }
      expect(method).toBe("GET");
      return Response.json(reply);
    }
    expect(url.host).toBe("business-api.tiktok.com");
    expect(headers.get("access-token")).toBe(TOKEN);
    expect(headers.get("x-creator-web-key")).toBeNull();
    if (method === "POST") {
      postCount++;
      expect(url.pathname).toBe("/open_api/v1.3/campaign/gmv_max/update/");
      const body = JSON.parse(String(init?.body));
      expect(Object.keys(body).sort()).toEqual(["advertiser_id", "budget", "campaign_id"]);
      expect(body.advertiser_id).toBe(binding.advertiserId);
      expect(body.campaign_id).toBe(CAMPAIGN);
      if (options.providerResult === "unknown") throw new Error("synthetic socket close");
      if (options.providerResult === "reject") return Response.json({ code: 123 });
      budget = body.budget;
      stamp = "2025-03-15 09:00:00";
      if (options.providerResult === "roi-drift") roi++;
      if (options.providerResult === "reject-with-drift") return Response.json({ code: 123 });
      if (options.providerResponse) return options.providerResponse();
      return Response.json({ code: 0, data: { campaign_id: CAMPAIGN } });
    }
    if (url.pathname.endsWith("/advertiser/info/")) return Response.json({ code: 0, data: { list: [{ advertiser_id: binding.advertiserId,
      timezone: options.timezone ?? "Asia/Bangkok", currency: options.currency ?? "THB" }] } });
    expect(url.searchParams.get("advertiser_id")).toBe(binding.advertiserId);
    if (url.pathname.endsWith("/identity/live/get/")) {
      expect(method).toBe("GET");
      expect(options.detectRoom).toBe(true);
      expect(Object.fromEntries(url.searchParams)).toEqual({ advertiser_id: binding.advertiserId, identity_id: binding.identityId,
        identity_type: binding.identityType, identity_authorized_bc_id: binding.identityAuthorizedBcId, cursor: "0" });
      return Response.json({ code: 0, data: { live_list: options.identityLive === "missing" ? [] : [{ live_id: ROOM,
        finish_timestamp: options.identityLive === "ended" ? `${TODAY} 09:00:00` : "1970-01-01 00:00:00" }] } });
    }
    if (url.pathname.endsWith("/gmv_max/campaign/get/")) return Response.json({ code: 0, data: readback({
      page_info: { page: 1, total_page: 1, total_number: 1 }, list: [{ campaign_id: CAMPAIGN,
        advertiser_id: options.wrongProviderScope ? CREATOR_BINDING.advertiserId : binding.advertiserId, operation_status: options.listedStatus ?? "ENABLE", modify_time: stamp,
        ...(secondaryStatus === undefined ? {} : { secondary_status: secondaryStatus }) }],
      ...options.campaignList }, "list") });
    if (url.pathname.endsWith("/campaign/gmv_max/info/")) return Response.json({ code: 0, data: readback({
      advertiser_id: binding.advertiserId, campaign_id: CAMPAIGN, campaign_name: "Fixture LIVE", shopping_ads_type: "LIVE",
      store_id: "0", store_authorized_bc_id: "0", operation_status: "ENABLE", budget, roas_bid: roi,
      optimization_goal: "VALUE", deep_bid_type: "VO_MIN_ROAS", schedule_type: "SCHEDULE_FROM_NOW",
      schedule_start_time: "2025-03-15 08:30:00", ...(options.nativeUnknown ? {} : { auto_budget_enabled: options.competing === true }),
      ...(detailSecondaryStatus === undefined ? {} : { secondary_status: detailSecondaryStatus }), promotion_days: { is_enabled: false }, identity_list: [{ identity_id: binding.identityId,
        identity_type: binding.identityType, identity_authorized_bc_id: binding.identityAuthorizedBcId }], ...options.campaignInfo }, "info") });
    if (url.pathname.endsWith("/gmv_max/report/get/")) {
      expect(method).toBe("GET");
      expect(headers.get("Cache-Control")).toBe("no-cache");
      expect(url.searchParams.get("store_ids")).toBe('["0"]');
      expect(url.searchParams.get("start_date")).toBe(TODAY);
      expect(url.searchParams.get("end_date")).toBe(TODAY);
      if (url.searchParams.get("dimensions") === '["room_id","stat_time_day"]') {
        expect(url.searchParams.get("filtering")).toBe(JSON.stringify({ campaign_ids: [CAMPAIGN] }));
        const list = options.room ? [{ dimensions: { room_id: ROOM, stat_time_day: `${TODAY} 00:00:00` },
          metrics: { live_status: options.room, live_launched_time: `${TODAY} ${options.detectRoom ? "08:55:00" : "15:55:00"}`,
            live_duration: "", cost: options.detectRoom ? options.roomCost : "0.00" } }] : [];
        return Response.json({ code: 0, data: { list, page_info: { ...pageInfo(list.length, 1, list.length ? 1 : 0), page_size: 20 } } });
      }
      expect(url.searchParams.get("filtering")).toBe('{"gmv_max_promotion_types":["LIVE"],"campaign_statuses":["STATUS_ALL"]}');
      return Response.json({ code: 0, data: daily(Number(url.searchParams.get("page"))) });
    }
    expect(url.pathname).toBe("/open_api/v1.3/report/integrated/get/");
    const list = [
      ...(options.targetAbsent ? [] : [{ dimensions: { campaign_id: CAMPAIGN, country_code: "TH", stat_time_day: TODAY }, metrics: { spend } }]),
      { dimensions: { campaign_id: OTHER_CAMPAIGN, country_code: "TH", stat_time_day: TODAY }, metrics: { spend: otherSpend } },
    ];
    return Response.json({ code: 0, data: { page_info: pageInfo(list.length), list, ...options.integrated } });
  }) as typeof fetch;
  const adapters = createCreatorWebBudgetAdapters({ loadToken: async () => TOKEN, fetchImpl, now: options.now ?? (() => new Date(NOW)), sleep: options.sleep ?? (async () => {}),
    extraBinding: extra,
    env: { CREATOR_READ_ENABLED: "true", CREATOR_WEB_BUDGET_MODE: options.mode ?? "live", CREATOR_WEB_BUDGET_LIVE_ENABLED: "true",
      CREATOR_AUTO_BUDGET_PPAN_SPEND_TREND_LIVE_ENABLED: options.spendTrend ? "true" : "false",
      CREATOR_AUTO_BUDGET_SRIHIW_SPEND_TREND_LIVE_ENABLED: options.sriTrend ? "true" : "false",
      CREATOR_WEB_SRIHIW_BUDGET_MODE: options.mode ?? "live", CREATOR_WEB_SRIHIW_BUDGET_LIVE_ENABLED: options.extraLive ? "true" : "false",
      ...(options.extraClient ? { [`CREATOR_WEB_${options.extraClient.toUpperCase()}_BUDGET_MODE`]: options.mode ?? "live",
        [`CREATOR_WEB_${options.extraClient.toUpperCase()}_BUDGET_LIVE_ENABLED`]: options.extraLive ? "true" : "false" } : {}),
      CREATOR_BUDGET_TEST_ENABLED: options.legacy ? "true" : "false", CREATOR_WEB_POLICY_BRIDGE_KEY: options.policyKey ?? KEY, ...scheduledEnv } });
  return { adapters, calls, queries, edit(value: number) { budget = value; stamp = "2025-03-15 08:59:30"; }, setSpend(value: string) { spend = value; },
    setRoi(value: number) { roi = value; }, setDetailSecondaryStatus(value: unknown) { detailSecondaryStatus = value; },
    setOtherSpend(value: string) { otherSpend = value; }, setDaily(value: typeof daily) { daily = value; }, setSecondaryStatus(value: unknown) { secondaryStatus = value; },
    readbackCounts() { return { info: readbackInfoCount, list: readbackListCount }; },
    async input(targetBudgetMinor = 310_000, source?: WebBudgetSource) {
      const ctx = await adapters.readContext(CAMPAIGN, source);
      return { campaignId: CAMPAIGN, reportingDate: TODAY, expectedBudgetMinor: ctx.budgetMinor, targetBudgetMinor,
        fingerprint: ctx.fingerprint, notAfter: LEASE_END, campaignCapMinor: policy.campaignCapMinor, clientDailyCapMinor: policy.clientDailyCapMinor,
        source, nativeAutoOff: true as const, noConcurrentChanges: true as const, canSend: async () => true };
    }, providerPosts() { return calls.filter(c => c.host === "business-api.tiktok.com" && c.method === "POST"); } };
}

describe("exact GMV campaign delivery telemetry", () => {
  it.each([
    ["CAMPAIGN_STATUS_ENABLE", "ENABLED"], ["CAMPAIGN_STATUS_BUDGET_EXCEED", "CAMPAIGN_BUDGET_EXHAUSTED"],
    ["CAMPAIGN_STATUS_TTS_ACCOUNT_BALANCE_INSUFFICIENT", "OTHER"], ["STATUS_NOT_DELIVERY", "OTHER"],
    ["CAMPAIGN_STATUS_BUDGET_EXHAUSTED", "OTHER"], ["campaign_status_budget_exceed", "OTHER"],
    [null, "OTHER"], ["", "OTHER"], [40001, "OTHER"],
  ] as const)("normalizes only exact scoped provider status %j", async (secondaryStatus, expected) => {
    const h = harness({ secondaryStatus });
    const view = await h.adapters.readContext(CAMPAIGN, "manual");
    expect(view.campaignDeliveryStatus).toBe(expected);
    expect(view).not.toHaveProperty("secondary_status");
    const listed = h.queries.find(x => x.path.endsWith("/gmv_max/campaign/get/") && x.query.filtering.includes("campaign_ids"));
    expect(JSON.parse(listed!.query.fields)).toContain("secondary_status");
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("does not invent an absent status or include delivery changes in the budget fingerprint", async () => {
    const h = harness();
    const absent = await h.adapters.readContext(CAMPAIGN, "manual");
    expect(absent).not.toHaveProperty("campaignDeliveryStatus");
    h.setSecondaryStatus("CAMPAIGN_STATUS_ENABLE");
    const enabled = await h.adapters.readContext(CAMPAIGN, "manual");
    h.setSecondaryStatus("CAMPAIGN_STATUS_BUDGET_EXCEED");
    const exhausted = await h.adapters.readContext(CAMPAIGN, "manual");
    expect(enabled.campaignDeliveryStatus).toBe("ENABLED");
    expect(exhausted.campaignDeliveryStatus).toBe("CAMPAIGN_BUDGET_EXHAUSTED");
    expect(new Set([absent.fingerprint, enabled.fingerprint, exhausted.fingerprint]).size).toBe(1);
    expect(await h.adapters.readPreArmContext!(CAMPAIGN)).not.toHaveProperty("campaignDeliveryStatus");
  });

  it("separates ROI-only adoption evidence from the exact writer fingerprint across all provider reads", async () => {
    const h = harness({ extraClient: "ashopbytheta", room: "ONGOING", detectRoom: true, roomCost: "20.00" });
    const before = await h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true);
    expect(before.settingsFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(before.nonRoiSettingsFingerprint).toMatch(/^[0-9a-f]{64}$/);
    const expected = { settingsFingerprint: before.settingsFingerprint, nonRoiSettingsFingerprint: before.nonRoiSettingsFingerprint };
    expect(await h.adapters.readPreArmContext!(CAMPAIGN)).toMatchObject(expected);
    expect(await h.adapters.readAutoDetectContext!(CAMPAIGN)).toMatchObject(expected);
    h.edit(3000);
    h.setSecondaryStatus("CAMPAIGN_STATUS_BUDGET_EXCEED");
    h.setDetailSecondaryStatus("CAMPAIGN_STATUS_BUDGET_EXCEED");
    const budgetEdit = await h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true);
    expect(budgetEdit).toMatchObject(expected);
    expect(budgetEdit.fingerprint).not.toBe(before.fingerprint);
    h.setRoi(16);
    const settingsEdit = await h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true);
    expect(settingsEdit.settingsFingerprint).not.toBe(budgetEdit.settingsFingerprint);
    expect(settingsEdit.fingerprint).not.toBe(budgetEdit.fingerprint);
    expect(settingsEdit.nonRoiSettingsFingerprint).toBe(before.nonRoiSettingsFingerprint);
    expect(await h.adapters.readPreArmContext!(CAMPAIGN)).toMatchObject({ settingsFingerprint: settingsEdit.settingsFingerprint,
      nonRoiSettingsFingerprint: settingsEdit.nonRoiSettingsFingerprint, fingerprint: settingsEdit.fingerprint });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each([
    ["campaign name", { campaign_name: "Another campaign name" }],
    ["schedule", { schedule_start_time: "2025-03-15 08:15:00" }],
    ["native budget policy", { auto_budget_enabled: true }],
    ["nested promotion ROI", { promotion_days: { is_enabled: false, adjusted_roas_bid: 12 } }],
  ] as const)("keeps a %s change in the non-ROI evidence", async (_label, campaignInfo) => {
    const h = harness(), edited = harness({ campaignInfo });
    const before = await h.adapters.readPreArmContext!(CAMPAIGN), after = await edited.adapters.readPreArmContext!(CAMPAIGN);
    expect(before?.nonRoiSettingsFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(after?.nonRoiSettingsFingerprint).not.toBe(before?.nonRoiSettingsFingerprint);
    expect(after?.settingsFingerprint).not.toBe(before?.settingsFingerprint);
    expect(after?.fingerprint).not.toBe(before?.fingerprint);
    expect((await edited.adapters.readScheduledLiveContext!(CAMPAIGN)).nonRoiSettingsFingerprint).toBe(after?.nonRoiSettingsFingerprint);
    expect(edited.providerPosts()).toHaveLength(0);
  });

  it("rejects the budget writer before POST if ROI changes after the proposal", async () => {
    const h = harness({ scheduledLive: true, room: "ONGOING", detectRoom: true, roomCost: "20.00" });
    const input = await h.input(336_000, "auto");
    const old = await h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true);
    h.setRoi(16); // Provider timestamp is deliberately unchanged in this fixture.
    const latest = await h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true);
    expect(latest.nonRoiSettingsFingerprint).toBe(old.nonRoiSettingsFingerprint);
    expect(latest.fingerprint).not.toBe(input.fingerprint);
    expect(await h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true })).toMatchObject({ outcome: "NOT_SENT", failureCode: "PRE_SEND_BASELINE_CHANGED" });
    expect(h.providerPosts()).toHaveLength(0);
  });
});

describe("exact read-only scheduled Auto context", () => {
  it.each(SCHEDULED_SCOPES)("can read an enabled future %s campaign without a spend row, room or write", async (_scope, options) => {
    const h = harness({ ...options, targetAbsent: true, nativeUnknown: true, campaignInfo: {
      schedule_type: "SCHEDULE_START_END", schedule_start_time: "2025-03-15 10:00:00", schedule_end_time: "2025-03-15 12:00:00" } });
    await expect(h.adapters.readPreArmContext!(CAMPAIGN)).resolves.toEqual({ campaignId: CAMPAIGN,
      reportingDate: TODAY, observedAt: NOW, budgetMinor: 280_000, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
      settingsFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), nonRoiSettingsFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/), nativeAutoState: "UNKNOWN",
      scheduleStartAt: "2025-03-15T10:00:00.000Z", scheduleEndAt: "2025-03-15T12:00:00.000Z" });
    expect(h.calls.map(x => [x.method, x.path])).toEqual([["GET", "/open_api/v1.3/advertiser/info/"],
      ["GET", "/open_api/v1.3/gmv_max/campaign/get/"], ["GET", "/open_api/v1.3/campaign/gmv_max/info/"]]);
    expect(h.queries[1].query.filtering).toBe(JSON.stringify({ gmv_max_promotion_types: ["LIVE_GMV_MAX"], campaign_ids: [CAMPAIGN] }));
    expect(h.queries[2].query.campaign_id).toBe(CAMPAIGN);
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("shares the real writer fingerprint and does not relax current spend or schedule checks", async () => {
    const h = harness({ extraClient: "ashopbytheta" });
    const armed = await h.adapters.readPreArmContext!(CAMPAIGN), current = await h.adapters.readContext(CAMPAIGN, "manual");
    expect(armed?.fingerprint).toBe(current.fingerprint);
    expect(armed?.scheduleEndAt).toBeNull();
    const future = harness({ extraClient: "bubpa_shop189", campaignInfo: { schedule_start_time: "2025-03-15 11:00:00" } });
    await expect(future.adapters.readPreArmContext!(CAMPAIGN)).resolves.not.toBeNull();
    await expect(future.adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow();
    const noSpend = harness({ extraClient: "ashopbytheta", targetAbsent: true });
    await expect(noSpend.adapters.readPreArmContext!(CAMPAIGN)).resolves.not.toBeNull();
    await expect(noSpend.adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow();
    expect(future.providerPosts()).toHaveLength(0);
    expect(noSpend.providerPosts()).toHaveLength(0);
  });

  it.each(["DISABLE", "DELETE"])("returns null for exact, confirmed inactive operation %s", async listedStatus => {
    const h = harness({ extraClient: "ashopbytheta", listedStatus });
    await expect(h.adapters.readPreArmContext!(CAMPAIGN)).resolves.toBeNull();
    expect(h.calls).toHaveLength(2);
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("returns null for a complete exact absent campaign or an expired exact schedule", async () => {
    const absent = harness({ extraClient: "bubpa_shop189", campaignList: { page_info: pageInfo(0, 1, 0), list: [] } });
    await expect(absent.adapters.readPreArmContext!(CAMPAIGN)).resolves.toBeNull();
    expect(absent.calls).toHaveLength(2);
    const expired = harness({ extraClient: "bubpa_shop189", campaignInfo: {
      schedule_type: "SCHEDULE_START_END", schedule_start_time: "2025-03-15 07:00:00", schedule_end_time: "2025-03-15 09:00:00" } });
    await expect(expired.adapters.readPreArmContext!(CAMPAIGN)).resolves.toBeNull();
    expect(expired.calls).toHaveLength(3);
  });

  it.each([
    { currency: "USD" }, { timezone: "UTC" }, { wrongProviderScope: true }, { listedStatus: "UNKNOWN" },
    { campaignList: { page_info: pageInfo(1, 1, 2), list: [] } },
    { campaignInfo: { identity_list: [] } }, { campaignInfo: { campaign_id: OTHER_CAMPAIGN } },
    { campaignInfo: { operation_status: "DISABLE" } }, { campaignInfo: { modify_time: "2025-03-15 08:56:00" } },
    { campaignInfo: { schedule_type: "SCHEDULE_START_END" } },
    { campaignInfo: { schedule_type: "SCHEDULE_START_END", schedule_end_time: "2025-03-15 08:00:00" } },
  ])("throws instead of treating uncertain or foreign evidence as absent: %j", async options => {
    const h = harness({ ...options, extraClient: "ashopbytheta" });
    await expect(h.adapters.readPreArmContext!(CAMPAIGN)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each(SCHEDULED_SCOPES)("forces a separately verified room only for the scheduled %s read", async (scope, options) => {
    const h = harness({ ...options, room: "ONGOING" });
    const active = await h.adapters.readScheduledLiveContext!(CAMPAIGN);
    expect(active).toMatchObject({ campaignId: CAMPAIGN, spendMinor: 210_009, deliveryVerified: true, liveDeliveryState: "LIVE",
      liveSessionId: ROOM, liveSessionStartedAt: "2025-03-15T08:55:00.000Z" });
    expect(h.calls.filter(x => x.path.endsWith("/advertiser/info/"))).toHaveLength(1);
    expect(h.calls.filter(x => x.path.endsWith("/gmv_max/report/get/"))).toHaveLength(1);
    if (["punpan_020", "srihiw", "nnshop5719"].includes(scope)) {
      h.calls.length = 0;
      await expect(h.adapters.readContext(CAMPAIGN)).resolves.toMatchObject({ deliveryVerified: false, liveDeliveryState: "UNKNOWN" });
      expect(h.calls.filter(x => x.path.endsWith("/gmv_max/report/get/"))).toHaveLength(0);
    }
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("rejects stale or day-crossing samples instead of returning evidence from a previous reporting day", async () => {
    for (const [before, after] of [[NOW, "2025-03-15T09:00:21.000Z"], ["2025-03-15T16:59:59.000Z", "2025-03-15T17:00:00.000Z"]]) {
      let nowCalls = 0;
      const h = harness({ extraClient: "ashopbytheta", now: () => new Date(++nowCalls < 3 ? before : after) });
      await expect(h.adapters.readPreArmContext!(CAMPAIGN)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
      expect(h.providerPosts()).toHaveLength(0);
    }
  });
});

describe("verified room dispatch boundary", () => {
  it.each(SCHEDULED_SCOPES)("%s uses current room evidence for exactly one +20%% send when authorized", async (_scope, options) => {
    const h = harness({ ...options, scheduledLive: true, extraLive: true, room: "ONGOING", nativeUnknown: true });
    const input = await h.input(336_000, "auto");
    const before = h.calls.length;
    await expect(h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND })).resolves.toMatchObject({
      outcome: "APPLIED_VERIFIED", observedBudgetMinor: 336_000 });
    const dispatchCalls = h.calls.slice(before);
    expect(dispatchCalls.filter(x => x.path.endsWith("/gmv_max/report/get/") && x.method === "GET")).toHaveLength(1);
    expect(h.providerPosts()).toHaveLength(1);
  });

  it.each(["not-authorized", "room-ended", "room-missing", "non-exact"] as const)("keeps the hybrid send closed when %s", async scenario => {
    const h = harness({ scheduledLive: scenario !== "not-authorized", room: scenario === "room-missing" ? undefined : scenario === "room-ended" ? "END" : "ONGOING" });
    const input = await h.input(scenario === "non-exact" ? 336_001 : 336_000, "auto");
    await expect(h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND })).resolves.toMatchObject({ outcome: "NOT_SENT" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each(SCHEDULED_SCOPES)("%s leases and sends the exact whole-baht target for verified LIVE Auto", async (_scope, options) => {
    const proof = { previousBudgetMinor: 497_664, targetBudgetMinor: 597_200, rounding: "ceil-baht" as const };
    const h = harness({ ...options, scheduledLive: true, extraLive: true, room: "ONGOING", detectRoom: true, roomCost: "4236.38", expectedLeaseBudget: proof });
    h.edit(4976.64);
    h.setSpend("4594.04");
    await expect(h.adapters.acquireLease(OP, 4, proof)).resolves.toMatchObject({ locked: true, operationId: OP });
    const input = await h.input(proof.targetBudgetMinor, "auto");
    await expect(h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true, autoRounding: "ceil-baht" }))
      .resolves.toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: proof.targetBudgetMinor });
    expect(h.providerPosts()).toHaveLength(1);
  });

  it.each([
    ["rounded down", { targetBudgetMinor: 597_196 }], ["not a whole baht", { targetBudgetMinor: 597_197 }],
    ["unapproved next baht", { targetBudgetMinor: 597_300 }], ["manual", { source: "manual" }],
    ["no room authorization", { evidenceMode: undefined, autoDetectLive: undefined }],
    ["below campaign cap", { campaignCapMinor: 597_199 }], ["below projected daily cap", { clientDailyCapMinor: 599_199 }],
    ["unverified final guard", { canSend: async () => false }],
  ] as const)("does not send a rounded target with %s", async (_case, changes) => {
    const h = harness({ extraClient: "koolkool888", scheduledLive: true, extraLive: true, room: "ONGOING", detectRoom: true, roomCost: "4236.38" });
    h.edit(4976.64);
    h.setSpend("4594.04");
    const input = await h.input(597_200, "auto");
    await expect(h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true, autoRounding: "ceil-baht", ...changes }))
      .resolves.toMatchObject({ outcome: "NOT_SENT" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("rejects malformed or non-authorized rounded lease proofs and does not extend the Ppan floor exception", async () => {
    const proof = { previousBudgetMinor: 497_664, targetBudgetMinor: 597_200, rounding: "ceil-baht" as const };
    const allowed = harness({ extraClient: "koolkool888", scheduledLive: true, extraLive: true });
    const off = harness({ extraClient: "koolkool888", extraLive: true });
    await expect(allowed.adapters.acquireLease(OP, 4, { ...proof, targetBudgetMinor: 597_197 })).rejects.toThrow("UNVERIFIED");
    await expect(allowed.adapters.acquireLease(OP, 4, { ...proof, targetBudgetMinor: 597_196, rounding: "floor-satang" })).rejects.toThrow("UNVERIFIED");
    await expect(off.adapters.acquireLease(OP, 4, proof)).rejects.toThrow("UNVERIFIED");
    expect([...allowed.calls, ...off.calls]).toHaveLength(0);
  });

  it("does not impose the new room check on an already-authorized legacy spend-trend send", async () => {
    for (const options of [{ spendTrend: true }, { extra: true, extraLive: true, sriTrend: true }]) {
      const h = harness({ ...options, room: "END", nativeUnknown: true });
      const { nativeAutoOff: _, noConcurrentChanges: __, ...input } = await h.input(336_000, "auto");
      await expect(h.adapters.dispatch({ ...input, evidenceMode: "spend-trend" })).resolves.toMatchObject({ outcome: "APPLIED_VERIFIED" });
      expect(h.calls.filter(x => x.path.endsWith("/gmv_max/report/get/"))).toHaveLength(0);
      expect(h.providerPosts()).toHaveLength(1);
    }
  });

  it("preserves Ppan legacy satang-floor and rejects whole-baht rounding on that legacy evidence", async () => {
    const h = harness({ spendTrend: true });
    h.edit(2800.01);
    const { nativeAutoOff: _, noConcurrentChanges: __, ...input } = await h.input(336_001, "auto");
    await expect(h.adapters.dispatch({ ...input, targetBudgetMinor: 336_100, evidenceMode: "spend-trend", autoRounding: "ceil-baht" }))
      .resolves.toMatchObject({ outcome: "NOT_SENT" });
    await expect(h.adapters.dispatch({ ...input, evidenceMode: "spend-trend", autoRounding: "floor-satang" }))
      .resolves.toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 336_001 });
    expect(h.providerPosts()).toHaveLength(1);
  });
});

describe("independent auto-detected room and strict budget contexts", () => {
  it.each(SCHEDULED_SCOPES)("can bind %s from corroborated current room without the campaign spend report or room cost", async (_scope, options) => {
    const h = harness({ ...options, targetAbsent: true, room: "ONGOING", detectRoom: true });
    const detected = await h.adapters.readAutoDetectContext!(CAMPAIGN);
    expect(detected).toMatchObject({ campaignId: CAMPAIGN, liveDeliveryState: "LIVE", liveSessionId: ROOM, deliveryVerified: true,
      liveSessionStartedAt: "2025-03-15T08:55:00.000Z" });
    expect(detected).not.toHaveProperty("roomSpendMinor");
    expect(h.calls.filter(x => x.path.endsWith("/report/integrated/get/"))).toHaveLength(0);
    expect(h.calls.filter(x => x.path.endsWith("/identity/live/get/"))).toHaveLength(1);
    await expect(h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("will not bind an ongoing room to a campaign whose schedule has not started", async () => {
    const h = harness({ room: "ONGOING", detectRoom: true, campaignInfo: { schedule_start_time: "2025-03-15 10:00:00" } });
    const stat = await h.adapters.readAutoDetectContext!(CAMPAIGN);
    expect(stat).toMatchObject({ campaignId: CAMPAIGN, scheduleStartAt: "2025-03-15T10:00:00.000Z" });
    expect(stat).not.toHaveProperty("liveSessionId");
    expect(h.calls).toHaveLength(3);
  });

  it("feeds fresh exact room cost and real campaign spend into the strict context", async () => {
    const h = harness({ room: "ONGOING", detectRoom: true, roomCost: "21.35" });
    await expect(h.adapters.readScheduledLiveContext!(CAMPAIGN, ROOM, true)).resolves.toMatchObject({
      liveDeliveryState: "LIVE", liveSessionId: ROOM, roomSpendMinor: 2135, spendMinor: 210009 });
    await expect(h.adapters.readScheduledLiveContext!(CAMPAIGN, OTHER_CAMPAIGN, true)).resolves.toMatchObject({ liveDeliveryState: "UNKNOWN" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each(["ready", "missing-cost", "ended-identity"] as const)("rechecks both sources and room cost on new hybrid dispatch: %s", async scenario => {
    const h = harness({ scheduledLive: true, room: "ONGOING", detectRoom: true,
      ...(scenario !== "missing-cost" ? { roomCost: "25.20" } : {}), ...(scenario === "ended-identity" ? { identityLive: "ended" as const } : {}) });
    const input = await h.input(336_000, "auto");
    const ready = scenario === "ready";
    const result = await h.adapters.dispatch({ ...input, evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true,
      canSend: async x => { if (ready) expect(x).toMatchObject({ roomSpendMinor: 2520, liveSessionId: ROOM }); return true; } });
    expect(result.outcome).toBe(ready ? "APPLIED_VERIFIED" : "NOT_SENT");
    expect(h.providerPosts()).toHaveLength(ready ? 1 : 0);
    expect(h.calls.filter(x => x.path.endsWith("/identity/live/get/"))).toHaveLength(1);
  });
});

describe("Ppan manual-only verified zero spend", () => {
  it("keeps the integrated account total when the complete GMV day has an explicit zero for each omitted row", async () => {
    const h = harness({ targetAbsent: true, daily: page => ({ page_info: pageInfo(3, page, 2),
      list: page === 1 ? [dailyRow(OTHER_CAMPAIGN, 20), dailyRow(MISSING_CAMPAIGN, 0)] : [dailyRow(CAMPAIGN)] }) });
    const read = await h.adapters.readContext(CAMPAIGN, "manual");
    expect(read).toMatchObject({ campaignId: CAMPAIGN, reportingDate: TODAY, spendMinor: 0, aggregateSpendMinor: 2_000,
      providerSpendObservedAt: null, deliveryVerified: false });
    const input = await h.input(310_000, "manual");
    expect(await h.adapters.dispatch(input)).toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 310_000 });
    expect(h.calls.filter(x => x.path.endsWith("/gmv_max/report/get/"))).toHaveLength(6);
    expect(h.providerPosts()).toHaveLength(1);
  });

  it.each([
    ["no exact row", [dailyRow(MISSING_CAMPAIGN)]],
    ["no explicit cost", [dailyRow(CAMPAIGN, null)]],
    ["nonzero exact cost", [dailyRow(CAMPAIGN, "0.01")]],
    ["nonzero other omitted cost", [dailyRow(CAMPAIGN), dailyRow(MISSING_CAMPAIGN, "0.01")]],
    ["unknown other omitted cost", [dailyRow(CAMPAIGN), dailyRow(MISSING_CAMPAIGN, "--")]],
    ["dedicated cost higher than integrated", [dailyRow(CAMPAIGN), dailyRow(OTHER_CAMPAIGN, "20.01")]],
    ["duplicate target", [dailyRow(CAMPAIGN), dailyRow(CAMPAIGN)]],
    ["wrong date", [dailyRow(CAMPAIGN, 0, { stat_time_day: "2025-03-14" })]],
    ["foreign advertiser", [dailyRow(CAMPAIGN, 0, { advertiser_id: "1234567890198765" })]],
    ["Shop row", [dailyRow(CAMPAIGN, 0, { store_id: OTHER_CAMPAIGN })]],
  ])("does not substitute zero with %s", async (_label, list) => {
    const h = harness({ targetAbsent: true, daily: () => ({ page_info: pageInfo(list.length), list }) });
    await expect(h.adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow("UNVERIFIED");
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("does not fall back from incomplete/mis-scoped integrated spend, wrong currency, or an incomplete dedicated day", async () => {
    for (const h of [harness({ targetAbsent: true, integrated: { page_info: pageInfo(2) } }),
      harness({ targetAbsent: true, integrated: { advertiser_id: SRIHIW.advertiserId } }), harness({ targetAbsent: true, currency: "USD" })]) {
      await expect(h.adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow();
      expect(h.calls.some(x => x.path.endsWith("/gmv_max/report/get/"))).toBe(false);
    }
    const truncated = harness({ targetAbsent: true, daily: () => ({ page_info: pageInfo(2), list: [dailyRow(CAMPAIGN)] }) });
    await expect(truncated.adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow("UNVERIFIED");
  });

  it("refuses normal and trend Auto, keeps other creators unchanged, and rechecks the manual fallback before send", async () => {
    const h = harness({ targetAbsent: true, spendTrend: true });
    await expect(h.adapters.readContext(CAMPAIGN)).rejects.toThrow("UNVERIFIED");
    await expect(h.adapters.readContext(CAMPAIGN, "auto")).rejects.toThrow("UNVERIFIED");
    await expect(harness({ extra: true, extraLive: true, targetAbsent: true }).adapters.readContext(CAMPAIGN, "manual")).rejects.toThrow("UNVERIFIED");
    expect(h.calls.some(x => x.path.endsWith("/gmv_max/report/get/"))).toBe(false);
    const input = await h.input(336_000, "manual");
    const { nativeAutoOff: _, noConcurrentChanges: __, ...common } = input;
    expect(await h.adapters.dispatch({ ...input, source: "auto" })).toMatchObject({ outcome: "NOT_SENT" });
    expect(await h.adapters.dispatch({ ...common, evidenceMode: "spend-trend" })).toMatchObject({ outcome: "NOT_SENT" });
    h.setDaily(() => ({ page_info: pageInfo(1), list: [dailyRow(CAMPAIGN, "0.01")] }));
    expect(await h.adapters.dispatch(input)).toMatchObject({ outcome: "NOT_SENT" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it("includes other integrated spend when rejecting a manual fallback budget that exceeds the total cap", async () => {
    const h = harness({ targetAbsent: true });
    const input = await h.input(310_000, "manual");
    h.setOtherSpend("4000.01");
    expect(await h.adapters.dispatch(input)).toMatchObject({ outcome: "NOT_SENT", failureCode: "PRE_SEND_CAP_REACHED" });
    expect(h.providerPosts()).toHaveLength(0);
  });
});

describe("Ppan web budget boundary", () => {
  it("reads fixed policy with a distinct key and validates lease/outcome envelopes", async () => {
    const { adapters } = harness();
    expect(await adapters.readPolicy()).toEqual({ revision: 4, campaignCapMinor: 600_000, clientDailyCapMinor: 700_000, readAt: NOW, locked: false });
    expect(await adapters.acquireLease(OP, 4)).toMatchObject({ locked: true, operationId: OP, expiresAt: LEASE_END });
    await expect(adapters.finishLease(OP, "NOT_SENT")).resolves.toBeUndefined();
    await expect(harness({ readAt: "2025-03-15T08:55:00.000Z" }).adapters.readPolicy()).rejects.toThrow("UNVERIFIED");
    const invalid = harness({ policyKey: "weak" });
    await expect(invalid.adapters.readPolicy()).rejects.toThrow("UNVERIFIED");
    expect(invalid.calls).toHaveLength(0);
  });

  it("uses an exact fresh scoped budget and returns success only after two matching readbacks", async () => {
    const h = harness();
    const input = await h.input();
    const before = h.calls.length;
    expect(await h.adapters.dispatch(input)).toEqual({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 310_000,
      observedFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(h.providerPosts()).toHaveLength(1);
    const after = h.calls.slice(before);
    expect(after.slice(after.findIndex(x => x.method === "POST") + 1).filter(x => x.path.endsWith("/info/"))).toHaveLength(2);
  });

  it("can safely request a decrease above spend", async () => {
    const h = harness();
    expect(await h.adapters.dispatch(await h.input(255_000))).toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 255_000 });
  });

  it("dispatches exact Ppan spend-trend with unknown native state, and rejects cross-scope and non-20% requests", async () => {
    for (const [h, target, outcome] of [
      [harness({ nativeUnknown: true, spendTrend: true }), 336_000, "APPLIED_VERIFIED"],
      [harness({ nativeUnknown: true }), 336_000, "NOT_SENT"],
      [harness({ nativeUnknown: true, spendTrend: true }), 336_001, "NOT_SENT"],
      [harness({ extra: true, extraLive: true, nativeUnknown: true, spendTrend: true }), 336_000, "NOT_SENT"],
      [harness({ competing: true, spendTrend: true }), 336_000, "NOT_SENT"],
    ] as const) {
      const { nativeAutoOff: _, noConcurrentChanges: __, ...input } = await h.input(target);
      expect(await h.adapters.dispatch({ ...input, evidenceMode: "spend-trend" })).toMatchObject({ outcome });
      expect(h.providerPosts()).toHaveLength(outcome === "APPLIED_VERIFIED" ? 1 : 0);
    }
  });

  it("requires explicit Ppan-only spend mode without opening the shared Auto switch", () => {
    const env = { CREATOR_READ_ENABLED: "true", CREATOR_WEB_BUDGET_MODE: "live", CREATOR_WEB_BUDGET_LIVE_ENABLED: "true",
      CREATOR_AUTO_BUDGET_PPAN_SPEND_TREND_LIVE_ENABLED: "true", CREATOR_AUTO_BUDGET_MODE: "shadow", CREATOR_AUTO_BUDGET_SRIHIW_MODE: "live" };
    expect(configuredPpanSpendTrendLive(env)).toBe(true);
    expect(configuredCreatorAutoBudgetMode(env)).toBe("shadow");
    expect(configuredCreatorAutoBudgetMode(env, "srihiw")).toBe("disabled");
    expect(configuredPpanSpendTrendLive({ ...env, CREATOR_WEB_BUDGET_LIVE_ENABLED: "false" })).toBe(false);
  });

  it.each(["disabled", "dry-run"])("does not dispatch in mode %s", async mode => {
    const h = harness({ mode });
    expect(await h.adapters.dispatch(await h.input())).toMatchObject({ outcome: "NOT_SENT", failureCode: "PRE_SEND_AUTHORITY_CHANGED" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each(["native", "legacy", "manual edit", "spent through target", "client cap", "expires", "revoked operator"])("blocks %s before write", async scenario => {
    const h = harness({ competing: scenario === "native", legacy: scenario === "legacy" });
    const input = await h.input();
    if (scenario === "manual edit") h.edit(2900);
    if (scenario === "spent through target") h.setSpend("3100.00");
    if (scenario === "client cap") h.setOtherSpend("4000.00");
    if (scenario === "expires") input.notAfter = "2025-03-15T09:00:02.000Z";
    if (scenario === "revoked operator") input.canSend = async () => false;
    expect(await h.adapters.dispatch(input)).toMatchObject({ outcome: "NOT_SENT" });
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each([["unknown", "PROVIDER_POST_TRANSPORT_UNKNOWN"], ["roi-drift", "READBACK_SETTINGS_CHANGED"],
    ["reject-with-drift", "PROVIDER_RESPONSE_NOT_SUCCESS"], ["reject", "PROVIDER_RESPONSE_NOT_SUCCESS"]] as const)("never resends a provider result: %s", async (providerResult, failureCode) => {
    const h = harness({ providerResult });
    expect(await h.adapters.dispatch(await h.input())).toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode });
    expect(h.providerPosts()).toHaveLength(1);
  });
});

describe("Srihiw exact budget writer boundary", () => {
  it("uses only Srihiw's own exact opt-in and leaves all other Creator Trend writers disabled", async () => {
    for (const [h, expected] of [
      [harness({ extra: true, extraLive: true, nativeUnknown: true, sriTrend: true }), "APPLIED_VERIFIED"],
      [harness({ extra: true, extraLive: true, nativeUnknown: true, spendTrend: true }), "NOT_SENT"],
      [harness({ extraClient: "nnshop5719", extraLive: true, sriTrend: true }), "NOT_SENT"],
      [harness({ nativeUnknown: true, sriTrend: true }), "NOT_SENT"],
    ] as const) {
      const { nativeAutoOff: _, noConcurrentChanges: __, ...input } = await h.input(336_000);
      expect(await h.adapters.dispatch({ ...input, evidenceMode: "spend-trend" })).toMatchObject({ outcome: expected });
      expect(h.providerPosts()).toHaveLength(expected === "APPLIED_VERIFIED" ? 1 : 0);
    }
  });
  it("uses the separately verified scope, policy lease and budget-only provider mutation", async () => {
    const h = harness({ extra: true, extraLive: true });
    expect(await h.adapters.acquireLease(OP, 4)).toMatchObject({ locked: true, operationId: OP });
    expect(await h.adapters.dispatch(await h.input())).toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 310_000 });
    expect(h.providerPosts()).toHaveLength(1);
  });
  it("keeps a Ppan live flag from enabling Srihiw and fails closed on a foreign row", async () => {
    const disabled = harness({ extra: true });
    expect(await disabled.adapters.dispatch(await disabled.input())).toMatchObject({ outcome: "NOT_SENT", failureCode: "PRE_SEND_AUTHORITY_CHANGED" });
    expect(disabled.providerPosts()).toHaveLength(0);
    const cross = harness({ extra: true, extraLive: true, wrongProviderScope: true });
    await expect(cross.input()).rejects.toThrow();
    expect(cross.providerPosts()).toHaveLength(0);
  });
});

describe("additional exact live budget scopes", () => {
  it.each(["nnshop5719", "ashopbytheta"] as const)("%s uses its own lease, exact advertiser token and a single budget-only send", async extraClient => {
    const blocked = harness({ extraClient });
    expect(await blocked.adapters.dispatch(await blocked.input())).toMatchObject({ outcome: "NOT_SENT", failureCode: "PRE_SEND_AUTHORITY_CHANGED" });
    expect(blocked.providerPosts()).toHaveLength(0);
    const h = harness({ extraClient, extraLive: true });
    expect(await h.adapters.acquireLease(OP, 4)).toMatchObject({ locked: true, operationId: OP });
    expect(await h.adapters.dispatch(await h.input())).toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 310_000 });
    expect(h.providerPosts()).toHaveLength(1);
    const wrong = harness({ extraClient, extraLive: true, wrongProviderScope: true });
    await expect(wrong.input()).rejects.toThrow();
    expect(wrong.providerPosts()).toHaveLength(0);
  });

  it("keeps global and neighboring flags from granting unconfigured or other advertiser access", () => {
    const env = { CREATOR_READ_ENABLED: "true", CREATOR_WEB_BUDGET_MODE: "live", CREATOR_WEB_BUDGET_LIVE_ENABLED: "true",
      CREATOR_AUTO_BUDGET_MODE: "live", CREATOR_AUTO_BUDGET_LIVE_ENABLED: "true",
      CREATOR_WEB_NNSHOP5719_BUDGET_MODE: "live", CREATOR_WEB_NNSHOP5719_BUDGET_LIVE_ENABLED: "true",
      CREATOR_AUTO_BUDGET_NNSHOP5719_MODE: "live", CREATOR_AUTO_BUDGET_NNSHOP5719_LIVE_ENABLED: "true",
      CREATOR_AUTO_BUDGET_ASHOPBYTHETA_MODE: "live", CREATOR_AUTO_BUDGET_ASHOPBYTHETA_LIVE_ENABLED: "true" };
    expect(configuredCreatorAutoBudgetMode(env, "nnshop5719")).toBe("live");
    expect(configuredCreatorAutoBudgetMode(env, "ashopbytheta")).toBe("disabled");
    expect(configuredCreatorWebBudgetMode(env, "shop-other" as CreatorBudgetScope)).toBe("disabled");
    expect(creatorBudgetPolicyPath("constructor" as CreatorBudgetScope)).toBeNull();
  });
});

describe("Web-only cap policy bridge", () => {
  const initial = { schemaVersion: 1, clientId: "srihiw", configured: false, readAt: NOW, locked: false, capWriteEnabled: true };
  const set = { ...initial, configured: true, revision: 1, campaignCapMinor: 500000, clientDailyCapMinor: 500000 };
  function setup(responses: Response[]) {
    const calls: { path: string; method?: string; body?: unknown }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.hostname).toBe("whale-buddy-ads-control-plane.onrender.com");
      expect(new Headers(init?.headers).get("x-creator-web-key")).toBe(KEY);
      expect(new Headers(init?.headers).get("access-token")).toBeNull();
      calls.push({ path: url.pathname, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const response = responses.shift();
      if (!response) throw new Error("socket closed");
      return response;
    }) as typeof fetch;
    return { calls, api: createCreatorWebCapAdapters({ fetchImpl, now: () => new Date(NOW), env: { CREATOR_WEB_POLICY_BRIDGE_KEY: KEY } }) };
  }
  it("only initializes Srihiw's missing cap with revision zero and the authenticated actor", async () => {
    const h = setup([Response.json(initial), Response.json(initial), Response.json(set)]);
    expect(await h.api.status("srihiw")).toEqual({ cap: null, capEditAllowed: true });
    await expect(h.api.update("srihiw", 22, 0, 500000, async () => true)).resolves.toEqual({ capMinor: 500000, revision: 1 });
    expect(h.calls.map(x => [x.method, x.path])).toEqual([["GET", "/internal/automation/srihiw/policy"],
      ["GET", "/internal/automation/srihiw/policy"], ["POST", "/internal/automation/srihiw/policy/cap"]]);
    expect(h.calls[2].body).toEqual({ revision: 0, capMinor: 500000, actorUserId: 22 });
  });
  it("does not send on stale, locked, revoked, or wrong-scope cap read", async () => {
    for (const [raw, code, role] of [[set, "CAP_CHANGED", true], [{ ...set, locked: true }, "CAP_LOCKED", true],
      [initial, "BUDGET_OPERATOR_DENIED", false], [{ ...initial, clientId: "punpan_020" }, "CAP_UPDATE_UNCONFIRMED", true]] as const) {
      const h = setup([Response.json(raw)]);
      await expect(h.api.update("srihiw", 22, "locked" in raw && raw.locked ? 1 : 0, 555000, async () => role)).rejects.toMatchObject({ code });
      expect(h.calls.map(c => c.method)).toEqual(["GET"]);
    }
  });
  it("uses the same policy compare-and-set and treats an unknown send outcome as refresh-only", async () => {
    const current = { ...policy, capWriteEnabled: true, clientDailyCapMinor: policy.campaignCapMinor };
    const changed = setup([Response.json(current), Response.json({ error: { code: "POLICY_CHANGED" } }, { status: 409 })]);
    await expect(changed.api.update("punpan_020", 22, 4, 550000, async () => true)).rejects.toMatchObject({ code: "CAP_CHANGED", httpStatus: 409 });
    expect(changed.calls.at(-1)?.path).toBe("/internal/automation/ppan/policy/cap");
    const unknown = setup([Response.json(current)]);
    await expect(unknown.api.update("punpan_020", 22, 4, 550000, async () => true)).rejects.toMatchObject({ code: "CAP_UPDATE_UNCONFIRMED" });
    expect(unknown.calls.filter(c => c.method === "POST")).toHaveLength(1);
  });
});

describe.each(SCHEDULED_SCOPES)("%s bounded readback convergence", (clientId, scope) => {
  const fixture = { ...scope, extraLive: true };

  it.each([
    ["input", "PRE_SEND_INPUT_UNVERIFIED"], ["context", "PRE_SEND_CONTEXT_UNAVAILABLE"], ["recheck", "PRE_SEND_RECHECK_FAILED"],
    ["authority", "PRE_SEND_AUTHORITY_CHANGED"], ["day", "PRE_SEND_REPORTING_DAY_CHANGED"], ["live", "PRE_SEND_LIVE_UNVERIFIED"],
    ["deadline", "PRE_SEND_DEADLINE_EXPIRED"], ["stale", "PRE_SEND_CONTEXT_STALE"], ["baseline", "PRE_SEND_BASELINE_CHANGED"],
    ["native", "PRE_SEND_NATIVE_AUTO_CONFLICT"], ["spent", "PRE_SEND_TARGET_ALREADY_SPENT"],
    ["cap-projection", "PRE_SEND_CAP_REACHED"], ["cap-target", "PRE_SEND_CAP_REACHED"],
  ] as const)("classifies rejected %s safely without changing the no-POST boundary", async (scenario, failureCode) => {
    const h = harness({ ...fixture, competing: scenario === "native", mode: scenario === "authority" ? "disabled" : "live",
      ...(scenario === "live" ? { scheduledLive: true, nativeUnknown: true, detectRoom: true, roomCost: "10.00" } : {}) });
    const canSend = async (latest: WebBudgetContext) => {
      if (scenario === "stale") latest.observedAt = "2025-03-15T08:59:34.000Z";
      return scenario !== "recheck";
    };
    const input = { ...await h.input(scenario === "live" ? 336000 : 310000, scenario === "live" ? "auto" : undefined), canSend,
      ...(scenario === "live" ? { evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true as const, autoRounding: "ceil-baht" as const } : {}) };
    if (scenario === "input") input.targetBudgetMinor = input.expectedBudgetMinor;
    if (scenario === "context") h.setRoi(Number.NaN);
    if (scenario === "day") input.reportingDate = "2025-03-14";
    if (scenario === "deadline") input.notAfter = "2025-03-15T09:00:02.000Z";
    if (scenario === "baseline") h.edit(2900);
    if (scenario === "spent") h.setSpend("3100.00");
    if (scenario === "cap-projection") h.setOtherSpend("4000.00");
    if (scenario === "cap-target") input.campaignCapMinor = input.targetBudgetMinor - 1;
    const result = await h.adapters.dispatch(input);
    expect(result).toEqual({ outcome: "NOT_SENT", failureCode });
    expect(h.providerPosts()).toHaveLength(0); expect(h.readbackCounts()).toEqual({ info: 0, list: 0 });
    expect(JSON.stringify(result)).not.toContain(TOKEN); expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("retries only GETs and accepts two exact target readbacks after a stale first pair", async () => {
    const pauses: number[] = [];
    const h = harness({ ...fixture, readbackInfo: (data, read) => read <= 2 ? { ...data, budget: 2800 } : data,
      sleep: async ms => { pauses.push(ms); } });
    const sent = await h.adapters.dispatch(await h.input());
    expect(sent).toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 310000 });
    expect(h.providerPosts()).toHaveLength(1);
    expect(h.readbackCounts()).toEqual({ info: 4, list: 4 });
    expect(pauses).toContain(1000);
    expect(h.calls.slice(h.calls.findIndex(c => c.method === "POST") + 1).every(c => c.method === "GET")).toBe(true);
  });

  it("never exceeds three GET pairs or repeats the POST when the target never converges", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, readbackInfo: data => ({ ...data, budget: 2800 }) });
      await expect(h.adapters.dispatch(await h.input())).resolves.toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode: "READBACK_BUDGET_NOT_CONVERGED" });
      expect(h.readbackCounts()).toEqual({ info: 6, list: 6 }); expect(h.providerPosts()).toHaveLength(1);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(TOKEN);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(KEY);
    } finally { warning.mockRestore(); }
  });

  it("stops before another pair when the 20-second readback window has insufficient time", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let clock = Date.parse(NOW);
      const h = harness({ ...fixture, now: () => new Date(clock), readbackInfo: data => {
        clock += 9000; return { ...data, budget: 2800 };
      } });
      await expect(h.adapters.dispatch(await h.input())).resolves.toMatchObject({ outcome: "OUTCOME_UNKNOWN" });
      expect(h.readbackCounts()).toEqual({ info: 2, list: 2 }); expect(h.providerPosts()).toHaveLength(1);
      expect(clock - Date.parse(NOW)).toBe(18000);
    } finally { warning.mockRestore(); }
  });

  it("does not accept a final matching LIST/body that completes after the 20-second deadline", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let clock = Date.parse(NOW);
      const h = harness({ ...fixture, now: () => new Date(clock), readbackList: (data, read) => {
        if (read === 2) clock += 20001;
        return data;
      } });
      await expect(h.adapters.dispatch(await h.input())).resolves.toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode: "READBACK_UNAVAILABLE" });
      expect(h.readbackCounts()).toEqual({ info: 2, list: 2 }); expect(h.providerPosts()).toHaveLength(1);
    } finally { warning.mockRestore(); }
  });

  it.each(["roas_bid", "campaign_name", "schedule_end_time"])("stops retrying immediately after a complete pair proves %s changed", async field => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, readbackInfo: data => ({ ...data,
        [field]: field === "roas_bid" ? 14 : field === "campaign_name" ? "unapproved settings edit" : "2035-03-15 09:00:00" }) });
      await expect(h.adapters.dispatch(await h.input())).resolves.toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode: "READBACK_SETTINGS_CHANGED" });
      expect(h.readbackCounts()).toEqual({ info: 2, list: 2 }); expect(h.providerPosts()).toHaveLength(1);
    } finally { warning.mockRestore(); }
  });

  it("also converges for verified-room Auto without issuing a second provider POST", async () => {
    const h = harness({ ...fixture, scheduledLive: true, nativeUnknown: true, room: "ONGOING", detectRoom: true, roomCost: "10.00",
      readbackInfo: (data, read) => read <= 2 ? { ...data, budget: 2800 } : data });
    const input = { ...await h.input(336000, "auto"), evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true as const, autoRounding: "ceil-baht" as const };
    await expect(h.adapters.dispatch(input)).resolves.toMatchObject({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: 336000 });
    expect(h.readbackCounts()).toEqual({ info: 4, list: 4 }); expect(h.providerPosts()).toHaveLength(1);
  });

  it.each([
    ["nonzero response", () => Response.json({ code: 123, request_id: "safe-response-id", message: TOKEN }), "PROVIDER_RESPONSE_NOT_SUCCESS"],
    ["HTTP failure", () => Response.json({ code: 0 }, { status: 503 }), "PROVIDER_RESPONSE_NOT_SUCCESS"],
    ["malformed body", () => new Response(`not-json:${TOKEN}`), "PROVIDER_RESPONSE_UNVERIFIED"],
    ["wrong scope", () => Response.json({ code: 0, data: { campaign_id: OTHER_CAMPAIGN } }), "PROVIDER_RESPONSE_SCOPE_MISMATCH"],
    ["wrong advertiser", () => Response.json({ code: 0, data: { advertiser_id: OTHER_CAMPAIGN } }), "PROVIDER_RESPONSE_SCOPE_MISMATCH"],
    ["transport failure", () => { throw new Error(TOKEN); }, "PROVIDER_POST_TRANSPORT_UNKNOWN"],
  ] as const)("records a safe %s without readback retries or POST replay", async (_label, providerResponse, failureCode) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, providerResponse });
      const result = await h.adapters.dispatch(await h.input());
      expect(result).toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode });
      expect(h.readbackCounts()).toEqual({ info: 0, list: 0 }); expect(h.providerPosts()).toHaveLength(1);
      expect(warning.mock.calls[0][1]).toMatchObject({ clientId, campaignId: CAMPAIGN, failureCode });
      expect(JSON.stringify([result, warning.mock.calls])).not.toContain(TOKEN);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(KEY);
    } finally { warning.mockRestore(); }
  });

  it.each([TOKEN, KEY])("never logs a credential echoed as a provider request ID: %s", async echoed => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, providerResponse: () => Response.json({ code: 123, request_id: echoed, message: echoed }) });
      await h.adapters.dispatch(await h.input());
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning.mock.calls[0][1]).toMatchObject({ failureCode: "PROVIDER_RESPONSE_NOT_SUCCESS", providerCode: 123, providerStatus: 200 });
      expect(warning.mock.calls[0][1]).not.toHaveProperty("providerRequestId", TOKEN);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(TOKEN);
      expect(JSON.stringify(warning.mock.calls)).not.toContain(KEY);
    } finally { warning.mockRestore(); }
  });

  it("waits for a stable LIST modify-time as well as two exact target budgets", async () => {
    const h = harness({ ...fixture, readbackList: (data, read) => ({ ...data, list: (data.list as Record<string, unknown>[])
      .map(row => ({ ...row, modify_time: read === 1 ? "2025-03-15 09:00:00" : "2025-03-15 09:00:01" })) }) });
    await expect(h.adapters.dispatch(await h.input())).resolves.toMatchObject({ outcome: "APPLIED_VERIFIED" });
    expect(h.readbackCounts()).toEqual({ info: 4, list: 4 }); expect(h.providerPosts()).toHaveLength(1);
  });

  it("does not accept just one matching budget followed by a stale second read", async () => {
    const h = harness({ ...fixture, readbackInfo: (data, read) => read === 2 ? { ...data, budget: 2800 } : data });
    await expect(h.adapters.dispatch(await h.input())).resolves.toMatchObject({ outcome: "APPLIED_VERIFIED" });
    expect(h.readbackCounts()).toEqual({ info: 4, list: 4 }); expect(h.providerPosts()).toHaveLength(1);
  });

  it("recovers a transient GET error without exposing its body or retrying POST", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, readbackInfo: (data, read) => { if (read === 1) throw new Error(TOKEN); return data; } });
      await expect(h.adapters.dispatch(await h.input())).resolves.toMatchObject({ outcome: "APPLIED_VERIFIED" });
      expect(h.readbackCounts()).toEqual({ info: 3, list: 2 }); expect(h.providerPosts()).toHaveLength(1);
      expect(warning).not.toHaveBeenCalled();
    } finally { warning.mockRestore(); }
  });

  it("also enforces an earlier operation deadline without accepting late matching reads", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let clock = Date.parse(NOW);
      const h = harness({ ...fixture, now: () => new Date(clock), readbackList: (data, read) => { if (read === 2) clock += 12001; return data; } });
      const input = { ...await h.input(), notAfter: new Date(clock + 12000).toISOString() };
      await expect(h.adapters.dispatch(input)).resolves.toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode: "READBACK_UNAVAILABLE" });
      expect(h.readbackCounts()).toEqual({ info: 2, list: 2 }); expect(h.providerPosts()).toHaveLength(1);
    } finally { warning.mockRestore(); }
  });

  it("never falls back to a foreign identity or advertiser during Auto readback retries", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({ ...fixture, scheduledLive: true, nativeUnknown: true, room: "ONGOING", detectRoom: true, roomCost: "10.00",
        readbackInfo: data => ({ ...data, identity_list: [{ ...(data.identity_list as Record<string, unknown>[])[0], identity_id: "unverified-other-identity" }] }) });
      const input = { ...await h.input(336000, "auto"), evidenceMode: LIVE_ROOM_SPEND_TREND, autoDetectLive: true as const, autoRounding: "ceil-baht" as const };
      await expect(h.adapters.dispatch(input)).resolves.toEqual({ outcome: "OUTCOME_UNKNOWN", failureCode: "READBACK_UNAVAILABLE" });
      expect(h.readbackCounts()).toEqual({ info: 3, list: 0 }); expect(h.providerPosts()).toHaveLength(1);
    } finally { warning.mockRestore(); }
  });
});

describe("exact scoped no-send lease cancellation", () => {
  it.each(SCHEDULED_SCOPES)("cancels only %s's exact operation without requiring a new-write flag or touching TikTok", async (clientId, scope) => {
    const h = harness({ ...scope, mode: "disabled", cancelLocked: true });
    await expect(h.adapters.cancelNotSent!(OP, 4)).resolves.toBeUndefined();
    expect(h.calls).toEqual([{ host: "whale-buddy-ads-control-plane.onrender.com", path: `/internal/automation${creatorBudgetPolicyPath(clientId)}/cancel-not-sent`, method: "POST" }]);
    expect(h.providerPosts()).toHaveLength(0);
  });

  it.each([
    { clientId: "srihiw" }, { operationId: OTHER_CAMPAIGN }, { status: "APPLIED_VERIFIED" }, { acquireCancelled: false },
    { locked: undefined }, { schemaVersion: 2 }, { unexpected: "not-an-acknowledgment" },
  ])("rejects a mismatched, incomplete, or non-cancellation receipt %j", async patch => {
    const h = harness({ cancelReply: { schemaVersion: 1, clientId: "punpan_020", operationId: OP, status: "NOT_SENT", acquireCancelled: true, locked: false, ...patch } });
    await expect(h.adapters.cancelNotSent!(OP, 4)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED"); expect(h.providerPosts()).toHaveLength(0);
  });

  it("preserves the explicit recovered-Bubpa campaign boundary without extending it to another scope", async () => {
    const h = harness({ extraClient: "bubpa_shop189", expectedCancelCampaign: CAMPAIGN });
    await expect(h.adapters.cancelNotSent!(OP, 4, CAMPAIGN)).resolves.toBeUndefined();
    const other = harness({ extraClient: "luckyandrich59" });
    await expect(other.adapters.cancelNotSent!(OP, 4, CAMPAIGN)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED"); expect(other.calls).toHaveLength(0);
    await expect(h.adapters.cancelNotSent!(OP, 4, "foreign")).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
  });

  it("validates exact operation/revision before any network request and rejects unknown scope construction", async () => {
    const h = harness();
    await expect(h.adapters.cancelNotSent!("not-an-operation", 4)).rejects.toThrow();
    await expect(h.adapters.cancelNotSent!(OP, 0)).rejects.toThrow(); expect(h.calls).toHaveLength(0);
    expect(() => createCreatorWebBudgetAdapters({ extraBinding: { ...SRIHIW, clientId: "not-configured" }, loadToken: async () => TOKEN })).toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
  });
});

describe("Bubpa recovered policy campaign boundary", () => {
  const RECOVERY = "bd40b02d-6b7d-4fb7-95f9-5943d79e5272";
  const binding = { ...SRIHIW, clientId: "bubpa_shop189", identityId: "synthetic-bubpa-recovery-identity" };
  const recovered = { ...policy, clientId: "bubpa_shop189", configured: true, writeCampaignId: CAMPAIGN, recoveryId: RECOVERY };
  function setup(raw = recovered, client = "bubpa_shop189") {
    const calls: { path: string; method: string; body: unknown }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://whale-buddy-ads-control-plane.onrender.com");
      expect(new Headers(init?.headers).get("x-creator-web-key")).toBe(KEY);
      expect(new Headers(init?.headers).get("access-token")).toBeNull();
      calls.push({ path: url.pathname, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      return Response.json(url.pathname.endsWith("/lease") ? { ...raw, locked: true, operationId: OP, expiresAt: LEASE_END } : raw);
    }) satisfies typeof fetch;
    return { calls, adapter: createCreatorWebBudgetAdapters({ extraBinding: { ...binding, clientId: client }, loadToken: async () => TOKEN,
      fetchImpl, now: () => new Date(NOW), env: { CREATOR_WEB_POLICY_BRIDGE_KEY: KEY } }) };
  }

  it("preserves the recovered campaign restriction and passes only the explicit fourth campaign argument to the lease", async () => {
    const h = setup();
    await expect(h.adapter.readPolicy()).resolves.toMatchObject({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY });
    await expect(h.adapter.acquireLease(OP, 4, undefined, CAMPAIGN)).resolves.toMatchObject({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY });
    expect(h.calls).toEqual([{ path: "/internal/automation/bubpa_shop189/policy", method: "GET", body: null },
      { path: "/internal/automation/bubpa_shop189/policy/lease", method: "POST", body: { operationId: OP, revision: 4, campaignId: CAMPAIGN } }]);
  });

  it("rejects missing/mismatched campaign identity on a recovered lease without touching TikTok", async () => {
    for (const campaignId of [undefined, OTHER_CAMPAIGN]) {
      const h = setup();
      await expect(h.adapter.acquireLease(OP, 4, undefined, campaignId)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
      expect(h.calls).toHaveLength(1);
    }
    const other = setup({ ...recovered, clientId: "srihiw" }, "srihiw");
    await expect(other.adapter.acquireLease(OP, 4, undefined, CAMPAIGN)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
    expect(other.calls).toHaveLength(0);
    await expect(other.adapter.readPolicy()).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
  });

  it.each([
    { ...recovered, recoveryId: undefined }, { ...recovered, writeCampaignId: undefined },
    { ...recovered, writeCampaignId: "wrong-campaign" }, { ...recovered, recoveryId: "wrong-recovery" },
  ])("rejects incomplete or invalid recovered policy metadata %#", async raw => {
    await expect(setup(raw as typeof recovered).adapter.readPolicy()).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
  });

  it("sends one explicit mocked quarantine request and requires an exact historical-UNKNOWN receipt", async () => {
    const input = { recoveryId: RECOVERY, operatorUserId: 22, oldOperationId: OP, oldCampaignId: OTHER_CAMPAIGN,
      newCampaignId: CAMPAIGN, revision: 4, acknowledgedUnknown: true as const };
    const receipt = { schemaVersion: 1, clientId: "bubpa_shop189", ...input, status: "QUARANTINED", historicalOutcome: "OUTCOME_UNKNOWN", locked: false };
    const calls: unknown[] = [];
    const fetchImpl = (async (inputUrl: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(inputUrl));
      expect(url.href).toBe("https://whale-buddy-ads-control-plane.onrender.com/internal/automation/bubpa_shop189/policy/recover-unknown");
      expect(init?.method).toBe("POST"); expect(new Headers(init?.headers).get("access-token")).toBeNull();
      expect(new Headers(init?.headers).get("x-creator-web-key")).toBe(KEY);
      calls.push(JSON.parse(String(init?.body))); return Response.json(receipt);
    }) satisfies typeof fetch;
    const env = { CREATOR_WEB_POLICY_BRIDGE_KEY: KEY, CREATOR_BUDGET_BUBPA_RECOVERY_ENABLED: "true" };
    await expect(quarantineBubpaUnknownLease(input, fetchImpl, env)).resolves.toMatchObject({ status: "QUARANTINED", historicalOutcome: "OUTCOME_UNKNOWN" });
    expect(calls).toEqual([input]);
    await expect(quarantineBubpaUnknownLease(input, fetchImpl, { ...env, CREATOR_BUDGET_BUBPA_RECOVERY_ENABLED: "false" })).rejects.toThrow();
    expect(calls).toHaveLength(1);
    for (const patch of [{ oldCampaignId: CAMPAIGN }, { historicalOutcome: "APPLIED_VERIFIED" }, { newCampaignId: OTHER_CAMPAIGN }]) {
      const bad = (async () => Response.json({ ...receipt, ...patch })) satisfies typeof fetch;
      await expect(quarantineBubpaUnknownLease(input, bad, env)).rejects.toThrow("WEB_BUDGET_ADAPTER_UNVERIFIED");
    }
  });
});
