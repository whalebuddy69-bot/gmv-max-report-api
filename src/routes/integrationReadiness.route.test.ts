import express, { type RequestHandler } from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { requireAdmin } from "../middleware/auth";
import { createIntegrationReadinessRouter } from "./integrationReadiness.route";

vi.mock("../services/auth.service", () => ({}));
vi.mock("../services/store.service", () => ({ listStoresForAdvertiser: vi.fn() }));

it("checks pilot, live session and admin before reading the exact pair; has no provider-write endpoint", async () => {
  let enabled = false;
  const authenticate: RequestHandler = (req, res, next) => {
    const role = req.get("authorization");
    if (role !== "admin" && role !== "viewer") { res.sendStatus(401); return; }
    req.user = { role } as never;
    next();
  };
  const listStores = vi.fn().mockResolvedValue([{ storeId: "001", storeName: "Test", isGmvMaxAvailable: true, exclusiveAdvertiserId: "002", storeAuthorizedBcId: "003" }]);
  const probeMcp = vi.fn(async () => ({ status: "not_configured" as const }));
  const app = express();
  app.use("/ads/integration-readiness", createIntegrationReadinessRouter({ enabled: () => enabled, authenticate, authorize: requireAdmin, listStores, probeMcp }));
  app.use((err: { httpStatus?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.sendStatus(err.httpStatus ?? 500);
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/ads/integration-readiness";
  const exact = base + "/shop?storeId=001&advertiserId=002";
  try {
    expect((await fetch(exact)).status).toBe(404);
    enabled = true;
    expect((await fetch(exact)).status).toBe(401);
    expect((await fetch(base + "/mcp", { headers: { authorization: "viewer" } })).status).toBe(403);
    expect((await fetch(exact + "&storeId=009", { headers: { authorization: "admin" } })).status).toBe(400);
    expect((await fetch(exact, { method: "POST", headers: { authorization: "admin" } })).status).toBe(404);
    expect(listStores).not.toHaveBeenCalled();
    expect(probeMcp).not.toHaveBeenCalled();
    const response = await fetch(exact, { headers: { authorization: "admin" } });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ advertiserId: "002", storeId: "001", status: "verified_read", writeEnabled: false });
    expect(listStores).toHaveBeenCalledTimes(1);
    expect(listStores).toHaveBeenCalledWith("002");
    expect(await (await fetch(base + "/mcp", { headers: { authorization: "admin" } })).json()).toEqual({ status: "not_configured", writeEnabled: false });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});
