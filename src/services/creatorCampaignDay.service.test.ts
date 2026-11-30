import { afterEach, describe, expect, it, vi } from "vitest";
import { createCreatorCampaignDayReader } from "./creatorCampaignDay.service";
import { CREATOR_BINDING, type CreatorMonitoringBinding } from "./creatorRead.service";

const DAY = "2026-11-08", AT = `${DAY}T07:00:00.000Z`, TOKEN = "fixture-do-not-expose-token";
const ACTIVE = "9000000000001", PAUSED = "9000000000002", ZERO = "9000000000003", OTHER = "9000000000004";
const b = CREATOR_BINDING;
const status = (campaign_id: string, operation_status = "DISABLE") => ({ advertiser_id: b.advertiserId, campaign_id, operation_status });
const row = (campaign_id: string, cost = "10.50", gmv = "42.00", views = 2) => ({
  dimensions: { campaign_id, stat_time_day: `${DAY} 00:00:00`, store_id: "0" },
  metrics: { cost, all_shops_gross_revenue: gmv, all_shops_orders: 0, live_views: views },
});
const page = (list: unknown[], page = 1, total_page = 1, total_number = list.length) => ({ list, page_info: { page, total_page, total_number, page_size: 100 } });
const detail = (id: string, operation = "DISABLE") => ({ ...status(id, operation),
  shopping_ads_type: "LIVE", store_id: "0", store_authorized_bc_id: "0", campaign_name: `Synthetic ${id}`,
  identity_list: [{ identity_id: b.identityId, identity_type: b.identityType, identity_authorized_bc_id: b.identityAuthorizedBcId }],
  budget: "100.00", roas_bid: 2.3, schedule_type: "SCHEDULE_FROM_NOW", schedule_start_time: `${DAY} 00:00:00`,
});
afterEach(() => vi.restoreAllMocks());

function setup({ list, report, info, metadata, binding = b }: {
  list?: (url: URL) => unknown; report?: (url: URL) => unknown; info?: (id: string) => unknown; metadata?: unknown;
  binding?: CreatorMonitoringBinding;
} = {}) {
  let time = new Date(AT);
  const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("https://business-api.tiktok.com");
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("Access-Token")).toBe(TOKEN);
    let data: unknown;
    if (url.pathname.endsWith("/advertiser/info/")) data = metadata ?? { list: [{ advertiser_id: binding.advertiserId, currency: "THB", timezone: "Asia/Bangkok" }] };
    else {
      expect(url.searchParams.get("advertiser_id")).toBe(binding.advertiserId);
      if (url.pathname.endsWith("/gmv_max/campaign/get/")) data = list ? list(url) : page([status(ACTIVE, "ENABLE"), status(PAUSED), status(ZERO)]);
      else if (url.pathname.endsWith("/gmv_max/report/get/")) data = report ? report(url) : page([row(PAUSED), row(ZERO, "0", "0", 0)]);
      else {
        expect(url.pathname.endsWith("/campaign/gmv_max/info/")).toBe(true);
        const id = url.searchParams.get("campaign_id")!;
        data = info ? info(id) : detail(id, id === ACTIVE ? "ENABLE" : "DISABLE");
      }
    }
    return Response.json({ code: data === null ? 40001 : 0, data });
  });
  const read = createCreatorCampaignDayReader({ fetchImpl: fetchImpl as unknown as typeof fetch,
    loadToken: async () => TOKEN, now: () => time, sleep: async () => {} }, binding);
  return { read, fetchImpl, setNow: (next: string) => { time = new Date(next); } };
}

describe("Creator same-day campaign reader", () => {
  it("includes an enabled campaign with unknown metrics, a verified paused campaign with activity, and omits zero inactive rows", async () => {
    const h = setup();
    const got = await h.read();
    expect(got).toMatchObject({ reportingDate: DAY, observedAt: AT, coverage: "complete", campaigns: [
      { campaignId: ACTIVE, operationStatus: "ENABLE", spendMinor: null, skuOrders: null, liveViews: null, roi: null, activityToday: false },
      { campaignId: PAUSED, operationStatus: "DISABLE", spendMinor: 1050, gmvMinor: 4200, skuOrders: 0, liveViews: 2, roi: 4, targetRoi: 2.3,
        activityToday: true, dailyBudgetMinor: 10000, scheduleStartAt: `${DAY}T00:00:00.000Z`, scheduleEndAt: null },
    ] });
    const [reportUrl] = h.fetchImpl.mock.calls[2];
    expect(Object.fromEntries(reportUrl.searchParams)).toEqual({ advertiser_id: b.advertiserId, store_ids: '["0"]', start_date: DAY, end_date: DAY,
      dimensions: '["campaign_id","stat_time_day"]', metrics: '["cost","all_shops_gross_revenue","all_shops_orders","live_views"]',
      filtering: '{"gmv_max_promotion_types":["LIVE"],"campaign_statuses":["STATUS_ALL"]}', page: "1", page_size: "100" });
    expect(h.fetchImpl.mock.calls.some(([url]) => url.searchParams.get("campaign_id") === ZERO)).toBe(false);
    expect(h.fetchImpl.mock.calls).toHaveLength(5);
  });

  it("paginates report and list and retains exact activity-only rows without making up a zero or ROI", async () => {
    const h = setup({ list: url => Number(url.searchParams.get("page")) === 1 ? page([status(ACTIVE, "ENABLE")], 1, 2, 2) : page([status(PAUSED)], 2, 2, 2),
      report: url => Number(url.searchParams.get("page")) === 1 ? page([row(ACTIVE, "0", "0", 0)], 1, 2, 2) : page([row(PAUSED, "0", "0", 3)], 2, 2, 2) });
    const got = await h.read();
    expect(got.coverage).toBe("complete");
    expect(got.campaigns).toHaveLength(2);
    expect(got.campaigns[1]).toMatchObject({ campaignId: PAUSED, activityToday: true, spendMinor: 0, roi: null });
  });

  it("separates verified foreign Creator labels from own rows and never exposes Shop or provider secrets", async () => {
    const h = setup({ report: () => page([row(OTHER), row(PAUSED)]), info: id => id === ACTIVE ? { ...detail(id, "ENABLE"), store_id: OTHER }
      : id === PAUSED ? { ...detail(id), campaign_name: `Safe ${TOKEN}` }
        : { ...detail(id), identity_list: [{ ...detail(id).identity_list[0], identity_id: "foreign-identity" }] } });
    const got = await h.read();
    expect(got.coverage).toBe("complete");
    expect(got.campaigns).toHaveLength(1);
    expect(got.campaigns[0]).toMatchObject({ campaignId: PAUSED, campaignName: "Safe [REDACTED]" });
    expect(got.readOnlyCampaigns).toEqual([{ campaignId: OTHER, campaignName: `Synthetic ${OTHER}`, operationStatus: "DISABLE",
      kind: "creator", reason: "DIFFERENT_CREATOR_IDENTITY" }]);
    expect(JSON.stringify(got.readOnlyCampaigns)).not.toMatch(/identity_id|budget|spend|roas|actions|store/);
    expect(JSON.stringify(got)).not.toContain(TOKEN);
  });

  it("retrieves all forty eligible rows without spending their detail allowance on metadata or pagination", async () => {
    const ids = Array.from({ length: 40 }, (_, index) => String(9100000000000 + index));
    const h = setup({ list: () => page(ids.map(id => status(id, "ENABLE"))), report: () => page([]), info: id => detail(id, "ENABLE") });
    const got = await h.read();
    expect(got.coverage).toBe("complete"); expect(got.campaigns).toHaveLength(40);
    expect(new Set(got.campaigns.map(value => value.campaignId))).toEqual(new Set(ids));
    expect(h.fetchImpl).toHaveBeenCalledTimes(43);
  });

  it("reserves five list and report pages plus forty exact detail reads within the bounded request budget", async () => {
    const ids = Array.from({ length: 40 }, (_, index) => String(9100000000000 + index));
    const h = setup({ list: url => { const n = Number(url.searchParams.get("page")); return page(ids.slice((n - 1) * 8, n * 8).map(id => status(id, "ENABLE")), n, 5, 40); },
      report: url => { const n = Number(url.searchParams.get("page")); return page(ids.slice((n - 1) * 8, n * 8).map(id => row(id)), n, 5, 40); },
      info: id => detail(id, "ENABLE") });
    expect(await h.read()).toMatchObject({ coverage: "complete", campaigns: expect.any(Array) });
    expect((await h.read()).campaigns).toHaveLength(40); expect(h.fetchImpl).toHaveBeenCalledTimes(51);
  });

  it.each(["transport", "wrong-advertiser", "duplicate", "changed-total"])("retains only complete validated earlier list pages after a later %s failure", async failure => {
    const h = setup({ list: url => Number(url.searchParams.get("page")) === 1 ? page([status(ACTIVE, "ENABLE")], 1, 2, 2)
      : failure === "transport" ? null : failure === "wrong-advertiser" ? page([{ ...status(OTHER, "ENABLE"), advertiser_id: "9876543210987" }], 2, 2, 2)
        : failure === "duplicate" ? page([status(ACTIVE, "ENABLE")], 2, 2, 2) : page([status(OTHER, "ENABLE")], 2, 2, 3),
      report: () => page([]), info: id => detail(id, "ENABLE") });
    const got = await h.read(); expect(got.coverage).toBe("partial");
    expect(got.campaigns.map(value => value.campaignId)).toEqual([ACTIVE]);
    expect(h.fetchImpl.mock.calls.filter(([url]) => url.pathname.endsWith("/campaign/gmv_max/info/")).map(([url]) => url.searchParams.get("campaign_id"))).toEqual([ACTIVE]);
  });

  it("retains earlier daily activity when a later report page fails without admitting a valid-looking fragment of that page", async () => {
    const h = setup({ list: () => page([]), report: url => Number(url.searchParams.get("page")) === 1 ? page([row(PAUSED)], 1, 2, 3)
      : page([row(OTHER), { ...row(ZERO), dimensions: { ...row(ZERO).dimensions, stat_time_day: "2026-11-07" } }], 2, 2, 3) });
    const got = await h.read(); expect(got.coverage).toBe("partial");
    expect(got.campaigns.map(value => value.campaignId)).toEqual([PAUSED]);
  });

  it("prioritizes today's activity, then recent ENABLE candidates, and skips proven expired zero-activity rows without using a display slot", async () => {
    const ids = Array.from({ length: 51 }, (_, index) => String(9200000000000 + index));
    const active = ids[0], expired = (id: string) => ({ ...detail(id, "ENABLE"), schedule_type: "SCHEDULE_START_END",
      schedule_start_time: "2026-11-07 00:00:00", schedule_end_time: "2026-11-08 01:00:00" });
    const h = setup({ list: () => page(ids.map(id => status(id, "ENABLE"))), report: () => page([row(active)]),
      info: id => id === active ? detail(id, "ENABLE") : expired(id) });
    const got = await h.read(); expect(got.coverage).toBe("partial");
    expect(got.campaigns.map(value => value.campaignId)).toEqual([active]);
    const inspected = h.fetchImpl.mock.calls.filter(([url]) => url.pathname.endsWith("/campaign/gmv_max/info/")).map(([url]) => url.searchParams.get("campaign_id"));
    expect(inspected).toHaveLength(50); expect(inspected.slice(0, 2)).toEqual([active, ids[50]]);
    expect(h.fetchImpl.mock.calls.length).toBeLessThanOrEqual(61);
  });

  it("continues beyond forty stale candidates to find an eligible row while preserving expired rows with today's activity", async () => {
    const ids = Array.from({ length: 45 }, (_, index) => String(9300000000000 + index));
    const h = setup({ list: () => page(ids.map(id => status(id, "ENABLE"))), report: () => page([row(ids[1])]),
      info: id => id === ids[0] ? detail(id, "ENABLE") : { ...detail(id, "ENABLE"), schedule_type: "START_END",
        schedule_start_time: "2026-11-07 00:00:00", schedule_end_time: "2026-11-08 01:00:00" } });
    const got = await h.read(); expect(got.coverage).toBe("complete");
    expect(got.campaigns.map(value => value.campaignId)).toEqual([ids[1], ids[0]]);
    expect(h.fetchImpl).toHaveBeenCalledTimes(48);
  });

  it("enforces the whole-read deadline without retrying or returning unverified candidate details", async () => {
    let wall = 1000; vi.spyOn(Date, "now").mockImplementation(() => wall);
    const h = setup({ list: () => { wall += 36_000; return page([status(ACTIVE, "ENABLE")]); }, report: () => page([]) });
    expect(await h.read()).toMatchObject({ coverage: "partial", campaigns: [] });
    expect(h.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not start provider reads after credential lookup has consumed the read deadline", async () => {
    let wall = 1000; vi.spyOn(Date, "now").mockImplementation(() => wall);
    const fetchImpl = vi.fn();
    const read = createCreatorCampaignDayReader({ loadToken: async () => { wall += 35_001; return TOKEN; },
      fetchImpl, now: () => new Date(AT), sleep: async () => {} }, b);
    expect(await read()).toEqual({ reportingDate: DAY, observedAt: null, coverage: "unavailable", campaigns: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shows Srihiw's verified same-advertiser different-BC LIVE only as a label with no financial values", async () => {
    const foreignId = "1883209196419249";
    // Exact incident advertiser/campaign; identity strings here are fixtures, not a rebinding.
    const binding = { ...b, advertiserId: "7603349337834192912", identityId: "srihiw-configured-binding" };
    const h = setup({ binding, list: () => page([{ ...status(foreignId, "ENABLE"), advertiser_id: binding.advertiserId }]), report: () => page([]), info: id => ({ ...detail(id, "ENABLE"),
      advertiser_id: binding.advertiserId,
      identity_list: [{ identity_id: "srihiw-other-verified-identity", identity_type: "BC_AUTH_TT", identity_authorized_bc_id: "7627179356976201746" }],
      tiktok_account_id: "7402957422148665361", campaign_name: `Different BC ${TOKEN}`, budget: "999999.00" }) });
    expect(await h.read()).toMatchObject({ coverage: "complete", campaigns: [], readOnlyCampaigns: [{ campaignId: foreignId,
      campaignName: "Different BC [REDACTED]", operationStatus: "ENABLE", kind: "creator", reason: "DIFFERENT_CREATOR_IDENTITY" }] });
    expect(Object.keys((await h.read()).readOnlyCampaigns![0]).sort()).toEqual(["campaignId", "campaignName", "kind", "operationStatus", "reason"]);
  });

  it("keeps a separate ten-label bound without allowing unrelated identities to consume owned campaign slots", async () => {
    const ids = Array.from({ length: 50 }, (_, index) => String(9400000000000 + index));
    const h = setup({ list: () => page(ids.map(id => status(id, "ENABLE"))), report: () => page([]), info: id => ({ ...detail(id, "ENABLE"),
      ...(Number(id) >= Number(ids[38]) ? { identity_list: [{ identity_id: "different-identity", identity_type: "BC_AUTH_TT", identity_authorized_bc_id: b.identityAuthorizedBcId }] } : {}) }) });
    const got = await h.read(); expect(got.coverage).toBe("partial");
    expect(got.readOnlyCampaigns).toHaveLength(10); expect(got.campaigns).toHaveLength(38);
    expect(h.fetchImpl).toHaveBeenCalledTimes(53);
  });

  it("rejects an explicit conflicting advertiser on the nested identity even for a same-advertiser top-level info row", async () => {
    const h = setup({ list: () => page([status(ACTIVE, "ENABLE")]), report: () => page([]), info: id => ({ ...detail(id, "ENABLE"),
      identity_list: [{ ...detail(id).identity_list[0], identity_id: "foreign-identity", advertiser_id: "9876543210987" }] }) });
    expect(await h.read()).toMatchObject({ coverage: "partial", campaigns: [] });
    expect((await h.read()).readOnlyCampaigns).toBeUndefined();
  });

  it.each(["wrong-advertiser", "wrong-campaign", "unknown-identity", "Shop"])("never exposes a foreign label for %s evidence", async scenario => {
    const h = setup({ list: () => page([status(ACTIVE, "ENABLE")]), report: () => page([]), info: id => ({ ...detail(id, "ENABLE"),
      identity_list: [{ identity_id: "foreign-identity", identity_type: scenario === "unknown-identity" ? "UNKNOWN" : "BC_AUTH_TT", identity_authorized_bc_id: b.identityAuthorizedBcId }],
      ...(scenario === "wrong-advertiser" ? { advertiser_id: "9876543210987" } : {}),
      ...(scenario === "wrong-campaign" ? { campaign_id: OTHER } : {}), ...(scenario === "Shop" ? { store_id: OTHER } : {}) }) });
    const got = await h.read(); expect(got.campaigns).toEqual([]); expect(got.readOnlyCampaigns).toBeUndefined();
    expect(got.coverage).toBe(scenario === "Shop" ? "complete" : "partial");
  });

  it.each([null, page([row(PAUSED), row(PAUSED)]), page([{ ...row(PAUSED), dimensions: { ...row(PAUSED).dimensions, stat_time_day: "2026-11-07" } }])])(
    "keeps only verified current campaigns with partial coverage when the daily report cannot be trusted", async report => {
      const h = setup({ report: () => report });
      const got = await h.read();
      expect(got).toMatchObject({ coverage: "partial", campaigns: [{ campaignId: ACTIVE, spendMinor: null, roi: null }] });
    });

  it("fails closed if account currency or timezone cannot be verified", async () => {
    const h = setup({ metadata: { list: [{ advertiser_id: b.advertiserId, currency: "USD", timezone: "Asia/Bangkok" }] } });
    expect(await h.read()).toEqual({ coverage: "unavailable", reportingDate: DAY, campaigns: [], observedAt: null });
    expect(h.fetchImpl.mock.calls).toHaveLength(1);
  });

  it("coalesces the same scoped day and never carries yesterday's campaign evidence across Bangkok midnight", async () => {
    const h = setup({ list: () => page([]), report: () => page([]) });
    await Promise.all([h.read(), h.read(), h.read()]);
    await h.read();
    expect(h.fetchImpl.mock.calls).toHaveLength(3);
    h.setNow("2026-11-08T17:00:00.000Z");
    expect(await h.read()).toMatchObject({ coverage: "complete", reportingDate: "2026-11-09" });
    expect(h.fetchImpl.mock.calls).toHaveLength(6);
  });
});
