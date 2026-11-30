import { describe, expect, it, vi } from "vitest";
import { StoreCatalog } from "../entities/StoreCatalog";
import { getStoreAuthorization } from "./storeAuthorization.service";
import { TokenExpiredError } from "../utils/errors";

const { repository, coverage } = vi.hoisted(() => ({
  repository: vi.fn(),
  coverage: vi.fn(),
}));
vi.mock("../db/dataSource", () => ({
  AppDataSource: { getRepository: repository, query: coverage },
}));
vi.mock("./dailySync.service", () => ({ discoverSyncTargets: vi.fn() }));

const advertiserId = "7613478301488480257";
const storeId = "7494473849038996565";
const historicalSync = "2026-11-10T10:12:06.755Z";

async function status(lastError: string, options: { exclusive?: string; enabled?: boolean } = {}) {
  repository.mockImplementation((entity) => ({
    find: async () => entity === StoreCatalog ? [{
      storeId, advertiserId, storeName: "Test", isGmvMaxAvailable: true,
      exclusiveAdvertiserId: options.exclusive, seenAt: new Date(historicalSync),
    }] : [{
      storeId, advertiserId, enabled: options.enabled ?? true, lastError, lastSyncedAt: new Date(historicalSync),
    }],
  }));
  coverage.mockResolvedValue([{ store_id: storeId, first_date: "2026-11-01", last_date: "2026-11-10", n: "8" }]);
  return (await getStoreAuthorization()).stores[0];
}

describe("store sync recovery guidance", () => {
  const revoked = new TokenExpiredError(advertiserId, "No permission to operate advertiser").message;

  it("exposes reauthorization for the original target without erasing report coverage", async () => {
    expect(await status(revoked)).toMatchObject({
      status: "notAuthorized", advertiserId, storeId, lastSyncedAt: historicalSync, rowCount: 8,
    });
  });

  it("preserves an explicit exclusive advertiser and disabled-state precedence", async () => {
    expect(await status(revoked, { exclusive: "7604075209272279048" })).toMatchObject({
      status: "notAuthorized", exclusiveAdvertiserId: "7604075209272279048",
    });
    expect(await status(revoked, { enabled: false })).toMatchObject({ status: "syncDisabled" });
  });

  it("does not offer reauthorization for missing shop bindings or temporary report errors", async () => {
    expect(await status(`ไม่พบ store ${storeId} หรือไม่มี store_authorized_bc_id`)).toMatchObject({
      status: "syncError", action: expect.stringContaining("Business Center"),
    });
    for (const error of ["52404: Internal error.", new TokenExpiredError("another").message]) {
      expect(await status(error)).toMatchObject({ status: "syncError" });
    }
  });
});
