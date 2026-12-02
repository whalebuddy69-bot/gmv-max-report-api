import { describe, expect, it, vi } from "vitest";
import { checkMcpReadiness, checkShopReadiness } from "./integrationReadiness.service";

const shop = { storeId: "100", storeName: "Test", isGmvMaxAvailable: true, exclusiveAdvertiserId: "200", storeAuthorizedBcId: "300", storeStatus: "ACTIVE" };

describe("Ads connection pilot", () => {
  it("requires a unique exact store, matching primary advertiser and a valid BC ID", async () => {
    const list = vi.fn().mockResolvedValue([shop]);
    await expect(checkShopReadiness("200", "100", list)).resolves.toEqual({ status: "verified_read" });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith("200");
    await expect(checkShopReadiness("201", "100", list)).resolves.toEqual({ status: "different_primary" });
    await expect(checkShopReadiness("200", "101", list)).resolves.toEqual({ status: "unverified_shop" });
    await expect(checkShopReadiness("200", "100", async () => [shop, shop])).resolves.toEqual({ status: "unverified_shop" });
    await expect(checkShopReadiness("200", "100", async () => [{ ...shop, exclusiveAdvertiserId: undefined }])).resolves.toEqual({ status: "unverified_binding" });
    await expect(checkShopReadiness("200", "100", async () => [{ ...shop, storeStatus: "INACTIVE" }])).resolves.toEqual({ status: "gmv_max_unavailable" });
    await expect(checkShopReadiness("200", "100", async () => { throw new Error("token"); })).resolves.toEqual({ status: "provider_unavailable" });
  });

  it("calls discovery only, scopes the bearer to the fixed endpoint, paginates JSON/SSE and returns only safe names", async () => {
    const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      expect(url).toBe("https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat");
      expect(init?.redirect).toBe("error");
      expect(init?.headers).toMatchObject({ authorization: "Bearer synthetic", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" });
      expect(request.method).toBe("tools/list");
      const data = { jsonrpc: "2.0", id: request.id, result: request.params.cursor
        ? { tools: [{ name: "gmv_max_shop" }] }
        : { nextCursor: "next", tools: [{ name: "advertiser_get", description: "not returned" }, { name: "gmv_max_status" }] } };
      return request.params.cursor
        ? new Response('data: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ' + JSON.stringify(data) + "\r\n\r\n", { headers: { "content-type": "text/event-stream" } })
        : Response.json(data);
    });
    await expect(checkMcpReadiness("synthetic", fetcher)).resolves.toEqual({
      status: "discovered", toolCount: 3, gmvMaxTools: ["gmv_max_shop", "gmv_max_status"],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("fails closed when credentials, matching response or provider permission are missing", async () => {
    const none = vi.fn();
    await expect(checkMcpReadiness(undefined, none)).resolves.toEqual({ status: "not_configured" });
    expect(none).not.toHaveBeenCalled();
    await expect(checkMcpReadiness("synthetic", async () => new Response(null, { status: 403 }))).resolves.toEqual({ status: "mcp_access_denied" });
    await expect(checkMcpReadiness("synthetic", async () => Response.json({
      jsonrpc: "2.0", id: "not-the-request", result: { tools: [] },
    }))).resolves.toEqual({ status: "mcp_unavailable" });
  });
});
