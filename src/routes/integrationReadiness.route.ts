import { Router } from "express";
import { z } from "zod";
import { requireAdmin, requireAuth } from "../middleware/auth";
import { listStoresForAdvertiser } from "../services/store.service";
import { checkMcpReadiness, checkShopReadiness, tiktokId } from "../services/integrationReadiness.service";

export function createIntegrationReadinessRouter(deps = {
  authenticate: requireAuth,
  authorize: requireAdmin,
  listStores: listStoresForAdvertiser,
  probeMcp: () => checkMcpReadiness(process.env.TIKTOK_MCP_DISCOVERY_ACCESS_TOKEN),
  enabled: () => process.env.ADS_INTEGRATION_READINESS_ENABLED === "true",
}) {
  const router = Router();
  const scope = z.object({ advertiserId: tiktokId, storeId: tiktokId }).strict();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!deps.enabled()) {
      res.status(404).json({ error: { code: "PILOT_DISABLED", message: "ยังไม่เปิดการตรวจ API/MCP" } });
      return;
    }
    next();
  }, deps.authenticate, deps.authorize);

  router.get("/shop", async (req, res) => {
    const parsed = scope.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: { code: "INVALID_SCOPE", message: "ระบุ Shop ID และ Ad Account ID ให้ครบ" } });
      return;
    }
    const { advertiserId, storeId } = parsed.data;
    res.json({ advertiserId, storeId, ...await checkShopReadiness(advertiserId, storeId, deps.listStores), writeEnabled: false });
  });

  let inFlight: Promise<Awaited<ReturnType<typeof checkMcpReadiness>>> | undefined;
  router.get("/mcp", async (_req, res, next) => {
    try {
      inFlight ??= deps.probeMcp().finally(() => { inFlight = undefined; });
      res.json({ ...await inFlight, writeEnabled: false });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
