import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  acquire: vi.fn(),
  sleep: vi.fn(),
}));

vi.mock("axios", () => ({
  default: {
    create: () => ({ get: mocks.get }),
    isAxiosError: (error: unknown) => Boolean((error as { isAxiosError?: boolean })?.isAxiosError),
  },
}));
vi.mock("../config", () => ({
  config: {
    tiktok: {
      baseUrl: "https://example.invalid/open_api/v1.3", timeoutMs: 30_000,
      maxQps: 8, maxQpm: 240, maxRetries: 2,
    },
  },
  API_LIMITS: { identityListPerRequest: 20, videoPageSize: 50, reportPageSize: 1_000 },
}));
vi.mock("../utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../utils/throttle", () => ({
  RateLimiter: class { acquire = mocks.acquire; },
  sleep: mocks.sleep,
  backoffDelayMs: (attempt: number) => 500 * 2 ** attempt,
  rateLimitDelayMs: (attempt: number) => 15_000 * 2 ** attempt,
}));

import { TikTokApiError, TokenExpiredError } from "../utils/errors";
import { TikTokApiService } from "./tiktokApi.service";

const report = {
  advertiserId: "7626301258982604808", storeId: "7494621802478930393", storeAuthorizedBcId: "trusted-bc",
  startDate: "2026-11-28", endDate: "2026-11-30", dimensions: ["campaign_id", "stat_time_day"],
  metrics: ["cost", "roi"], filtering: { gmv_max_promotion_types: ["PRODUCT"] },
};
const rows = [{ dimensions: { campaign_id: "campaign-1", stat_time_day: "2026-11-30" }, metrics: { cost: "10", roi: "2" } }];
const success = (list = rows, totalPage = 1) => ({ data: { code: 0, message: "OK", data: { list, page_info: { total_page: totalPage } } } });
const providerError = (code: number, message: string, requestId = "request-final") => ({
  data: { code, message, request_id: requestId, data: {} },
});
const httpError = (code: number, message: string, status = 400) => ({
  isAxiosError: true, response: { status, data: providerError(code, message).data },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.acquire.mockResolvedValue(undefined);
  mocks.sleep.mockResolvedValue(undefined);
});

describe("bounded Shop report retries", () => {
  it("retries exact 52404 Internal error on the same report page without metric fallback", async () => {
    mocks.get.mockResolvedValueOnce(providerError(52404, "Internal error.")).mockResolvedValueOnce(success());
    const result = await new TikTokApiService("test-token", report.advertiserId).getReport(report);

    expect(result).toEqual({ rows, droppedMetrics: [] });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get.mock.calls[0]).toEqual(mocks.get.mock.calls[1]);
    expect(mocks.get.mock.calls[0][0]).toBe("/gmv_max/report/get/");
    expect(mocks.sleep.mock.calls).toEqual([[500]]);
    expect(mocks.acquire).toHaveBeenCalledTimes(2);
  });

  it("also retries the exact error when TikTok uses a non-2xx response", async () => {
    mocks.get.mockRejectedValueOnce(httpError(52404, "Internal error.", 500)).mockResolvedValueOnce(success());
    expect(await new TikTokApiService("test-token", report.advertiserId).getReport(report)).toEqual({ rows, droppedMetrics: [] });
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.sleep.mock.calls).toEqual([[500]]);
  });

  it("shares one finite attempt budget across rate and internal failures, preserving the final request id", async () => {
    mocks.get.mockResolvedValueOnce(providerError(40000, "Request too frequent."))
      .mockResolvedValueOnce(providerError(52404, "Internal error."))
      .mockResolvedValueOnce(providerError(52404, "Internal error.", "last-request-id"));
    await expect(new TikTokApiService("test-token", report.advertiserId).getReport(report)).rejects.toMatchObject({
      name: "TikTokApiError", endpoint: "/gmv_max/report/get/", apiCode: 52404, requestId: "last-request-id",
    });
    expect(mocks.get).toHaveBeenCalledTimes(3);
    expect(mocks.sleep.mock.calls).toEqual([[15_000], [1_000]]);
    expect(mocks.acquire).toHaveBeenCalledTimes(3);
    expect(mocks.get.mock.calls.every((call) => call[1].params.metrics === JSON.stringify(report.metrics))).toBe(true);
  });

  it("retries only the failing page, not already fetched pages or other report types", async () => {
    mocks.get.mockResolvedValueOnce(success(rows, 2))
      .mockResolvedValueOnce(providerError(52404, "Internal error."))
      .mockResolvedValueOnce(success(rows, 2));
    const result = await new TikTokApiService("test-token", report.advertiserId).getReport(report);
    expect(result.rows).toEqual([...rows, ...rows]);
    expect(mocks.get.mock.calls.map((call) => call[1].params.page)).toEqual([1, 2, 2]);
    expect(mocks.get.mock.calls.every((call) => call[0] === "/gmv_max/report/get/")).toBe(true);
    expect(mocks.get.mock.calls[1]).toEqual(mocks.get.mock.calls[2]);
  });

  it("does not retry 52404 on store discovery", async () => {
    mocks.get.mockResolvedValue(providerError(52404, "Internal error."));
    await expect(new TikTokApiService("test-token", report.advertiserId).listStores()).rejects.toBeInstanceOf(TikTokApiError);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("does not expand the 52404 exception to the separate video-list endpoint", async () => {
    mocks.get.mockResolvedValue(providerError(52404, "Internal error."));
    await expect(new TikTokApiService("test-token", report.advertiserId).getReport({ ...report, videoList: true })).rejects.toBeInstanceOf(TikTokApiError);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.get.mock.calls[0][0]).toBe("/gmv_max/video_list/report/get/");
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it.each([
    [52404, "Permission denied."], [52404, "Internal error: invalid store."], [50000, "Internal error."],
  ])("does not retry unverified code/message pair %i %s", async (code, message) => {
    mocks.get.mockResolvedValue(providerError(code, message));
    await expect(new TikTokApiService("test-token", report.advertiserId).getReport(report)).rejects.toBeInstanceOf(TikTokApiError);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("backs off for exact 40000 Request too frequent without rescanning stores", async () => {
    mocks.get.mockResolvedValueOnce(providerError(40000, "Request too frequent."))
      .mockResolvedValueOnce(providerError(40000, "Request too frequent"))
      .mockResolvedValueOnce({ data: { code: 0, message: "OK", data: { store_list: [] } } });
    expect(await new TikTokApiService("test-token", report.advertiserId).listStores()).toEqual([]);
    expect(mocks.get).toHaveBeenCalledTimes(3);
    expect(mocks.sleep.mock.calls).toEqual([[15_000], [30_000]]);
    expect(mocks.get.mock.calls[0]).toEqual(mocks.get.mock.calls[2]);
  });

  it("backs off for an HTTP 429 carrying exact 40000 Request too frequent", async () => {
    mocks.get.mockRejectedValueOnce(httpError(40000, "Request too frequent.", 429)).mockResolvedValueOnce(success());
    expect(await new TikTokApiService("test-token", report.advertiserId).getReport(report)).toEqual({ rows, droppedMetrics: [] });
    expect(mocks.sleep.mock.calls).toEqual([[15_000]]);
  });

  it.each([40016, 51021])("preserves existing known rate-limit code %i", async (code) => {
    mocks.get.mockResolvedValueOnce(providerError(code, "Please try again.")).mockResolvedValueOnce(success());
    await new TikTokApiService("test-token", report.advertiserId).getReport(report);
    expect(mocks.sleep.mock.calls).toEqual([[15_000]]);
  });

  it.each([
    [40105, "Access token expired."],
    [40000, "Access token was revoked."],
    [40105, "Access token invalid; rate limit no longer applicable."],
  ])("never retries token/auth failure %i", async (code, message) => {
    mocks.get.mockResolvedValue(providerError(code, message));
    await expect(new TikTokApiService("test-token", report.advertiserId).getReport(report)).rejects.toBeInstanceOf(TokenExpiredError);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("does not confuse a no-permission advertiser response with a rate limit", async () => {
    mocks.get.mockResolvedValue(providerError(40000, "You do not have permission to operate this advertiser."));
    await expect(new TikTokApiService("test-token", report.advertiserId).listStores()).rejects.toMatchObject({ apiCode: 40000 });
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("does not back off for invalid parameters mentioning rate limit or frequency", async () => {
    mocks.get.mockResolvedValue(providerError(40002, "Invalid frequency parameter; rate limit is not applicable."));
    await expect(new TikTokApiService("test-token", report.advertiserId).getReport(report)).rejects.toBeInstanceOf(TikTokApiError);
    expect(mocks.get).toHaveBeenCalledTimes(1);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("preserves deliberate invalid-metric negotiation separately from transient retry", async () => {
    mocks.get.mockResolvedValueOnce(providerError(40002, "Invalid roi metric, rate limit is not applicable."))
      .mockResolvedValueOnce(success());
    const result = await new TikTokApiService("test-token", report.advertiserId).getReport(report);
    expect(result.droppedMetrics).toEqual(["roi"]);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.get.mock.calls.map((call) => JSON.parse(call[1].params.metrics))).toEqual([["cost", "roi"], ["cost"]]);
    expect(mocks.sleep).not.toHaveBeenCalled();
  });

  it("still retries transport-only server errors with the existing bounded backoff", async () => {
    mocks.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 }, message: "Unavailable" })
      .mockResolvedValueOnce(success());
    expect(await new TikTokApiService("test-token", report.advertiserId).getReport(report)).toEqual({ rows, droppedMetrics: [] });
    expect(mocks.sleep.mock.calls).toEqual([[500]]);
  });
});
