import { describe, expect, it, vi } from "vitest";
import {
  createCreatorWebBudgetService, WebBudgetAdapters, WebBudgetMode, WebBudgetPolicy, WebBudgetRecord, WebBudgetStore,
} from "./creatorWebBudget.service";
import { LIVE_ROOM_SPEND_TREND, type CreatorBudgetScope } from "./creatorBudgetScope";

const CAMPAIGN = "90000000000001", OTHER_CAMPAIGN = "90000000000002", OWNER = 27;
const CURRENT = 120_000, TARGET = 150_000;
const PREPARE = { expectedCampaignId: CAMPAIGN, expectedBudgetMinor: CURRENT, targetBudgetMinor: TARGET };
function harness(initialMode: WebBudgetMode = "dry-run", clientId: CreatorBudgetScope = "punpan_020") {
  let mode = initialMode, at = Date.parse("2026-06-09T04:00:00.000Z");
  let cap: Omit<WebBudgetPolicy, "readAt"> = { revision: 3, campaignCapMinor: 600_000, clientDailyCapMinor: 800_000, locked: false };
  let context: Omit<Awaited<ReturnType<WebBudgetAdapters["readContext"]>>, "observedAt"> = {
    campaignId: CAMPAIGN, reportingDate: "2026-06-09", budgetMinor: CURRENT, spendMinor: 40_000, aggregateSpendMinor: 160_000,
    fingerprint: "a".repeat(64), nativeAutoState: "UNKNOWN",
  };
  const rows = new Map<string, WebBudgetRecord>(), trace: string[] = [];
  const iso = () => new Date(at).toISOString();
  const store: WebBudgetStore = {
    async create(p) { rows.set(p.operationId, { ...p, status: "PREPARED", observedBudgetMinor: null }); },
    async get(owner, id) { const row = rows.get(id); return row?.ownerId === owner ? { ...row } : null; },
    async hasFence() { return [...rows.values()].some(row => row.status === "PROCESSING" || row.status === "OUTCOME_UNKNOWN"); },
    async reserve(owner, id, selectedMode) {
      const row = rows.get(id);
      if (!row || row.ownerId !== owner || row.status !== "PREPARED" || row.mode !== selectedMode || Date.parse(row.expiresAt) <= at
        || [...rows.values()].some(item => item.status === "PROCESSING" || item.status === "OUTCOME_UNKNOWN")) return null;
      rows.set(id, { ...row, status: "PROCESSING" }); trace.push("reserve");
      return { ...row, status: "PROCESSING" };
    },
    markLeaseAttempted: vi.fn(async (owner, id) => {
      const row = rows.get(id);
      if (!row || row.ownerId !== owner || row.status !== "PROCESSING" || row.leaseHandoff) return false;
      rows.set(id,{...row,leaseHandoff:"INTENT"}); return true;
    }),
    async finish(owner, id, value) {
      const row = rows.get(id);
      if (!row || row.ownerId !== owner || row.status !== "PROCESSING") throw new Error("not reserved");
      const done: WebBudgetRecord = { ...row, status: value.status, observedBudgetMinor: value.observedBudgetMinor,
        ...(row.leaseHandoff ? {leaseHandoff:"PENDING"} : {}) };
      rows.set(id, done); trace.push("finish"); return done;
    },
  };
  const adapters = {
    readPolicy: vi.fn<WebBudgetAdapters["readPolicy"]>(async () => ({ ...cap, readAt: iso() })),
    readContext: vi.fn<WebBudgetAdapters["readContext"]>(async () => ({ ...context, observedAt: iso() })),
    readScheduledLiveContext: vi.fn<NonNullable<WebBudgetAdapters["readScheduledLiveContext"]>>(async () => ({ ...context, observedAt: iso() })),
    acquireLease: vi.fn<WebBudgetAdapters["acquireLease"]>(async operationId => {
      trace.push("lease"); return { ...cap, locked: true, readAt: iso(), operationId, expiresAt: new Date(at + 60_000).toISOString() };
    }),
    dispatch: vi.fn<WebBudgetAdapters["dispatch"]>(async input => {
      trace.push("dispatch");
      return await input.canSend({ ...context, observedAt: iso() }) ? { outcome: "APPLIED_VERIFIED", observedBudgetMinor: input.targetBudgetMinor } : { outcome: "NOT_SENT" };
    }),
    finishLease: vi.fn<WebBudgetAdapters["finishLease"]>(async () => { trace.push("release"); }),
    cancelNotSent: vi.fn<NonNullable<WebBudgetAdapters["cancelNotSent"]>>(async () => { trace.push("cancel"); }),
  };
  const deliverHandoff = async (id: string) => {
    const row = rows.get(id)!;
    if (row.leaseHandoff !== "PENDING") return;
    if (row.status === "NOT_SENT") await adapters.cancelNotSent(id,row.cap.revision,row.cap.writeCampaignId);
    else if (row.status !== "SIMULATED" && row.status !== "PREPARED" && row.status !== "PROCESSING") await adapters.finishLease(id,row.status);
    rows.set(id,{...row,leaseHandoff:"ACKED"});
  };
  const service = createCreatorWebBudgetService({ store, adapters, clientId, mode: () => mode, now: () => new Date(at),deliverHandoff });
  const confirm = (operationId: string, owner = OWNER, recheck = async () => true) =>
    service.confirm(owner, { operationId, nativeAutoOff: true, noConcurrentChanges: true }, recheck);
  return { rows, trace, store, service, adapters, confirm, deliverHandoff, setMode: (value: WebBudgetMode) => { mode = value; },
    setCap: (value: Partial<typeof cap>) => { cap = { ...cap, ...value }; },
    setContext: (value: Partial<typeof context>) => { context = { ...context, ...value }; },
    move: (ms: number) => { at += ms; } };
}

describe("Creator web budget workflow", () => {
  it.each(["PRE_SEND_RECHECK_FAILED","PRE_SEND_BASELINE_CHANGED","private raw response"])("stores only a safe pre-send diagnostic without changing NOT_SENT: %s",async failureCode=>{
    const h=harness("live"),p=await h.service.prepare(OWNER,PREPARE),finish=vi.spyOn(h.store,"finish");
    h.adapters.dispatch.mockResolvedValueOnce({outcome:"NOT_SENT",failureCode:failureCode as never});
    expect(await h.confirm(p.operationId)).toMatchObject({status:"NOT_SENT",observedBudgetMinor:null});
    expect(finish).toHaveBeenCalledWith(OWNER,p.operationId,expect.objectContaining({status:"NOT_SENT",
      reason:failureCode.startsWith("PRE_SEND_")?failureCode:"NOT_SENT"}));
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);expect(h.adapters.finishLease).not.toHaveBeenCalled();
    expect(h.adapters.cancelNotSent).toHaveBeenCalledTimes(1);
  });

  it.each(["false","throw"])("never requests a remote lease if durable lease-intent persistence returns %s",async failure=>{
    const h=harness("live"),p=await h.service.prepare(OWNER,PREPARE);
    if(failure==="false")vi.mocked(h.store.markLeaseAttempted).mockResolvedValueOnce(false);
    else vi.mocked(h.store.markLeaseAttempted).mockRejectedValueOnce(new Error("private database diagnostics"));
    expect(await h.confirm(p.operationId)).toMatchObject({status:"NOT_SENT"});
    expect(h.rows.get(p.operationId)?.leaseHandoff).toBeUndefined();
    expect(h.adapters.acquireLease).not.toHaveBeenCalled();expect(h.adapters.dispatch).not.toHaveBeenCalled();
    expect(h.adapters.cancelNotSent).not.toHaveBeenCalled();expect(h.adapters.finishLease).not.toHaveBeenCalled();
  });

  it("retains a durable cancellation after a lost lease response, with no replay on confirmation or mode-off retry",async()=>{
    const h=harness("live"),p=await h.service.prepare(OWNER,PREPARE);
    h.adapters.acquireLease.mockRejectedValueOnce(new Error("lost remote acquisition response"));
    h.adapters.cancelNotSent.mockRejectedValueOnce(new Error("remote unavailable"));
    expect(await h.confirm(p.operationId)).toMatchObject({status:"NOT_SENT"});
    expect(h.rows.get(p.operationId)?.leaseHandoff).toBe("PENDING");
    expect(await h.confirm(p.operationId)).toMatchObject({status:"NOT_SENT"});
    h.setMode("disabled");await h.deliverHandoff(p.operationId);
    expect(h.rows.get(p.operationId)?.leaseHandoff).toBe("ACKED");
    expect(h.adapters.acquireLease).toHaveBeenCalledTimes(1);expect(h.adapters.dispatch).not.toHaveBeenCalled();
    expect(h.adapters.cancelNotSent.mock.calls).toEqual([[p.operationId,3,undefined],[p.operationId,3,undefined]]);
    expect(h.adapters.finishLease).not.toHaveBeenCalled();
  });

  it("keeps verified manual financial proof unchanged while its terminal handoff retries",async()=>{
    const h=harness("live"),p=await h.service.prepare(OWNER,PREPARE);
    h.adapters.finishLease.mockRejectedValueOnce(new Error("bridge unavailable"));
    expect(await h.confirm(p.operationId)).toEqual({operationId:p.operationId,status:"APPLIED_VERIFIED",observedBudgetMinor:TARGET});
    expect(h.rows.get(p.operationId)?.leaseHandoff).toBe("PENDING");
    h.setMode("disabled");await h.deliverHandoff(p.operationId);
    expect(h.rows.get(p.operationId)).toMatchObject({leaseHandoff:"ACKED",status:"APPLIED_VERIFIED",observedBudgetMinor:TARGET});
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);expect(h.adapters.acquireLease).toHaveBeenCalledTimes(1);
  });

  it("shows only the cap in read mode, with no prepare or dispatch in the default-disabled mode", async () => {
    const h = harness("disabled");
    expect(await h.service.status(true)).toMatchObject({ mode: "disabled", cap: { revision: 3 }, canPrepare: false });
    await expect(h.service.prepare(OWNER, PREPARE)).rejects.toMatchObject({ code: "BUDGET_MODE_DISABLED" });
    expect(h.adapters.readContext).not.toHaveBeenCalled();
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("stores an expiring owner-bound proposal, simulates, and never acquires a live lease or writes", async () => {
    const h = harness();
    const p = await h.service.prepare(OWNER, PREPARE);
    expect(p).toMatchObject({ mode: "dry-run", campaignId: CAMPAIGN, currentBudgetMinor: CURRENT,
      targetBudgetMinor: TARGET, projectedClientSpendMinor: 270_000, expiresAt: "2026-06-09T04:02:00.000Z" });
    expect(p).not.toHaveProperty("ownerId"); expect(p).not.toHaveProperty("fingerprint");
    await expect(h.confirm(p.operationId, OWNER + 1)).rejects.toMatchObject({ httpStatus: 404 });
    expect(await h.confirm(p.operationId)).toEqual({ operationId: p.operationId, status: "SIMULATED", observedBudgetMinor: null });
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "SIMULATED" });
    expect(h.trace).toEqual(["reserve", "finish"]);
    expect(h.adapters.acquireLease).not.toHaveBeenCalled(); expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...PREPARE, targetBudgetMinor: CURRENT }, "BUDGET_NO_CHANGE"],
    [{ ...PREPARE, targetBudgetMinor: 40_000 }, "BUDGET_BELOW_SPEND"],
    [{ ...PREPARE, targetBudgetMinor: 39_999 }, "BUDGET_BELOW_SPEND"],
    [{ ...PREPARE, targetBudgetMinor: 600_001 }, "BUDGET_CAP_EXCEEDED"],
    [{ ...PREPARE, expectedCampaignId: OTHER_CAMPAIGN }, "BUDGET_BASELINE_CHANGED"],
    [{ ...PREPARE, expectedBudgetMinor: CURRENT + 1 }, "BUDGET_BASELINE_CHANGED"],
    [{ ...PREPARE, targetBudgetMinor: TARGET + .1 }, "BUDGET_INPUT_INVALID"],
  ])("refuses invalid/no-op/overspent/above-cap proposals", async (input, code) => {
    const h = harness();
    await expect(h.service.prepare(OWNER, input)).rejects.toMatchObject({ code });
    expect(h.rows.size).toBe(0);
  });

  it("also includes other campaign spend in the client-day cap", async () => {
    const h = harness(); h.setCap({ campaignCapMinor: TARGET, clientDailyCapMinor: 269_999 });
    await expect(h.service.prepare(OWNER, PREPARE)).rejects.toMatchObject({ code: "BUDGET_CAP_EXCEEDED" });
  });

  it.each([
    { budgetMinor: CURRENT + 10 }, { fingerprint: "b".repeat(64) }, { campaignId: OTHER_CAMPAIGN },
    { spendMinor: TARGET }, { aggregateSpendMinor: 800_000 }, { nativeAutoState: "ENABLED" as const },
  ])("rechecks changed provider facts before attempting the live lease", async drift => {
    const h = harness("live"), p = await h.service.prepare(OWNER, PREPARE); h.setContext(drift);
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "NOT_SENT" });
    expect(h.adapters.acquireLease).not.toHaveBeenCalled(); expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("blocks cap revisions, expired prepares and dry-run-to-live replay", async () => {
    const h = harness(), p = await h.service.prepare(OWNER, PREPARE);
    h.setMode("live"); await expect(h.confirm(p.operationId)).rejects.toMatchObject({ code: "BUDGET_MODE_CHANGED" });
    h.setMode("dry-run"); h.setCap({ revision: 4 }); expect(await h.confirm(p.operationId)).toMatchObject({ status: "NOT_SENT" });
    const next = await h.service.prepare(OWNER, PREPARE); h.move(120_001);
    await expect(h.confirm(next.operationId)).rejects.toMatchObject({ code: "BUDGET_PROPOSAL_EXPIRED" });
    expect(await h.service.operation(OWNER, next.operationId)).toMatchObject({ status: "NOT_SENT" });
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("persists one send fence and accepts only exact readback before releasing the lease", async () => {
    const h = harness("live"), p = await h.service.prepare(OWNER, PREPARE);
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "APPLIED_VERIFIED", observedBudgetMinor: TARGET });
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "APPLIED_VERIFIED" });
    expect(h.trace).toEqual(["reserve", "lease", "dispatch", "finish", "release"]);
    expect(h.adapters.readContext.mock.calls).toEqual([[CAMPAIGN, "manual"], [CAMPAIGN, "manual"]]);
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);
    expect(h.adapters.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      targetBudgetMinor: TARGET, expectedBudgetMinor: CURRENT, nativeAutoOff: true, noConcurrentChanges: true, source: "manual",
      campaignCapMinor: 600_000, clientDailyCapMinor: 800_000, notAfter: "2026-06-09T04:01:00.000Z", canSend: expect.any(Function),
    }));
  });

  it("keeps manual-only read evidence out of Auto and gives a safe actionable manual read error", async () => {
    const h = harness("live");
    h.adapters.readContext.mockRejectedValueOnce(new Error("private provider diagnostics"));
    await expect(h.service.prepare(OWNER, PREPARE)).rejects.toMatchObject({ code: "BUDGET_CONTEXT_UNVERIFIED", httpStatus: 409 });
    expect(h.rows.size).toBe(0);
    const p = await h.service.prepare(OWNER, PREPARE, "auto");
    expect(h.adapters.readContext).toHaveBeenLastCalledWith(CAMPAIGN, "auto");
    await expect(h.confirm(p.operationId)).rejects.toMatchObject({ code: "BUDGET_OPERATION_NOT_FOUND" });
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("retains uncertainty when response or exact readback is unavailable, and forbids a second operation", async () => {
    const h = harness("live"), p = await h.service.prepare(OWNER, PREPARE);
    h.adapters.dispatch.mockResolvedValueOnce({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: TARGET + 1 });
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "OUTCOME_UNKNOWN", observedBudgetMinor: null });
    expect(await h.service.status(true)).toMatchObject({ canPrepare: false });
    expect(h.adapters.finishLease).toHaveBeenCalledWith(p.operationId, "OUTCOME_UNKNOWN");
    await expect(h.service.prepare(OWNER, PREPARE)).rejects.toMatchObject({ code: "BUDGET_WRITE_FENCED" });
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "OUTCOME_UNKNOWN" });
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);
  });

  it("keeps the lease if terminal persistence fails after sending", async () => {
    const h = harness("live"), p = await h.service.prepare(OWNER, PREPARE);
    vi.spyOn(h.store, "finish").mockRejectedValueOnce(new Error("uncertain durable commit"));
    await expect(h.confirm(p.operationId)).rejects.toThrow("uncertain durable commit");
    expect(await h.service.operation(OWNER, p.operationId)).toMatchObject({ status: "PROCESSING" });
    expect(h.adapters.finishLease).not.toHaveBeenCalled();
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "PROCESSING" });
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);
  });

  it("rechecks permission immediately before dispatch and rejects a crossed lease deadline", async () => {
    const h = harness("live"), p = await h.service.prepare(OWNER, PREPARE);
    const auth = vi.fn(async () => true).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await h.confirm(p.operationId, OWNER, auth)).toMatchObject({ status: "NOT_SENT" });
    expect(auth).toHaveBeenCalledTimes(3);
    const next = await h.service.prepare(OWNER, PREPARE);
    h.adapters.acquireLease.mockImplementationOnce(async operationId => ({ ...(await h.adapters.readPolicy()), locked: true,
      operationId, expiresAt: "2026-06-09T04:00:01.000Z" }));
    expect(await h.confirm(next.operationId)).toMatchObject({ status: "NOT_SENT" });
    expect(h.adapters.dispatch).toHaveBeenCalledTimes(1);
  });
});

describe("Creator verified LIVE whole-baht Auto writer", () => {
  const BASE = 497_664, CEILING_TARGET = 597_200;
  const live = { nativeAutoOff: true as const, noConcurrentChanges: true as const, evidenceMode: LIVE_ROOM_SPEND_TREND };
  const op = { expectedCampaignId: CAMPAIGN, expectedBudgetMinor: BASE, targetBudgetMinor: CEILING_TARGET };
  function ready(scope: CreatorBudgetScope = "koolkool888") {
    const h = harness("live", scope);
    h.setCap({ autoLineReady: true });
    h.setContext({ budgetMinor: BASE, deliveryVerified: true, liveDeliveryState: "LIVE", liveSessionId: OTHER_CAMPAIGN,
      liveSessionStartedAt: "2026-06-09T03:00:00.000Z" });
    return h;
  }

  it.each(["koolkool888", "boomkan", "luckyandrich59", "allmars77"] as const)("sends only the exact approved ceiling proof for %s to the lease and strict room writer", async clientId => {
    const h = ready(clientId), row = await h.service.prepare(OWNER, op, "auto");
    h.adapters.dispatch.mockResolvedValueOnce({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: CEILING_TARGET, observedFingerprint: "b".repeat(64) });
    expect(await h.service.confirm(OWNER, { operationId: row.operationId, ...live }, async () => true, async () => true, "ceil-baht"))
      .toMatchObject({ status: "APPLIED_VERIFIED", observedBudgetMinor: CEILING_TARGET });
    expect(h.adapters.acquireLease).toHaveBeenCalledWith(row.operationId, 3,
      { previousBudgetMinor: BASE, targetBudgetMinor: CEILING_TARGET, rounding: "ceil-baht" });
    expect(h.adapters.dispatch).toHaveBeenCalledWith(expect.objectContaining({ source: "auto", evidenceMode: LIVE_ROOM_SPEND_TREND,
      autoRounding: "ceil-baht", expectedBudgetMinor: BASE, targetBudgetMinor: CEILING_TARGET }));
  });

  it.each((["koolkool888","allmars77"] as const).flatMap(clientId=>[597_196,597_197,597_201].map(targetBudgetMinor=>({clientId,targetBudgetMinor}))))(
    "does not reserve or lease a malformed rounded target $targetBudgetMinor for $clientId", async ({clientId,targetBudgetMinor}) => {
    const h = ready(clientId), row = await h.service.prepare(OWNER, { ...op, targetBudgetMinor }, "auto");
    await expect(h.service.confirm(OWNER, { operationId: row.operationId, ...live }, async () => true, async () => true, "ceil-baht"))
      .rejects.toMatchObject({ code: "BUDGET_INPUT_INVALID" });
    expect(h.trace).toHaveLength(0);
  });

  it("uses only the explicit Allmars77 policy ceiling, never a default cap or another account's authority",async()=>{
    const h=harness("live","allmars77");
    h.setCap({campaignCapMinor:300_000,clientDailyCapMinor:300_000});
    h.setContext({budgetMinor:30_000,spendMinor:24_000,aggregateSpendMinor:24_000});
    await expect(h.service.prepare(OWNER,{expectedCampaignId:CAMPAIGN,expectedBudgetMinor:30_000,targetBudgetMinor:300_001}))
      .rejects.toMatchObject({code:"BUDGET_CAP_EXCEEDED"});
    const row=await h.service.prepare(OWNER,{expectedCampaignId:CAMPAIGN,expectedBudgetMinor:30_000,targetBudgetMinor:36_000});
    expect(row.cap).toMatchObject({campaignCapMinor:300_000,clientDailyCapMinor:300_000});
    expect(h.adapters.acquireLease).not.toHaveBeenCalled();expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("does not use rounded authority for manual or legacy non-room paths", async () => {
    const h = ready("punpan_020"), manual = await h.service.prepare(OWNER, op), auto = await h.service.prepare(OWNER, op, "auto");
    await expect(h.service.confirm(OWNER, { operationId: manual.operationId, ...live }, async () => true, undefined, "ceil-baht"))
      .rejects.toMatchObject({ code: "BUDGET_INPUT_INVALID" });
    await expect(h.service.confirm(OWNER, { operationId: auto.operationId, evidenceMode: "spend-trend" }, async () => true, async () => true, "ceil-baht"))
      .rejects.toMatchObject({ code: "BUDGET_INPUT_INVALID" });
    expect(h.trace).toHaveLength(0);
  });

  it("still refuses to acquire a lease when LIVE evidence disappears or the rounded projection exceeds the cap", async () => {
    const h = ready(), row = await h.service.prepare(OWNER, op, "auto");
    h.setContext({ liveDeliveryState: "UNKNOWN", deliveryVerified: false });
    expect(await h.service.confirm(OWNER, { operationId: row.operationId, ...live }, async () => true, async () => true, "ceil-baht"))
      .toMatchObject({ status: "NOT_SENT" });
    expect(h.adapters.acquireLease).not.toHaveBeenCalled();
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
    h.setCap({ campaignCapMinor: CEILING_TARGET - 1 });
    await expect(h.service.prepare(OWNER, op, "auto")).rejects.toMatchObject({ code: "BUDGET_CAP_EXCEEDED" });
  });
});

describe("Creator audited successor campaign authority", () => {
  const RECOVERY = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
  const OTHER_RECOVERY = "a47ac10b-58cc-4372-a567-0e02b2c3d479";

  it("uses the exact successor for fence status and rejects the old or another campaign before preparing", async () => {
    const h = harness("live", "bubpa_shop189"), fence = vi.spyOn(h.store, "hasFence");
    h.setCap({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY });
    expect(await h.service.status(true)).toMatchObject({ canPrepare: true, cap: { writeCampaignId: CAMPAIGN, recoveryId: RECOVERY } });
    expect(fence).toHaveBeenLastCalledWith(CAMPAIGN);
    h.setContext({ campaignId: OTHER_CAMPAIGN });
    await expect(h.service.prepare(OWNER, { ...PREPARE, expectedCampaignId: OTHER_CAMPAIGN }))
      .rejects.toMatchObject({ code: "BUDGET_RECOVERY_CAMPAIGN_RESTRICTED" });
    expect(fence).toHaveBeenLastCalledWith(OTHER_CAMPAIGN);
    expect(h.rows.size).toBe(0);
    expect(h.adapters.acquireLease).not.toHaveBeenCalled();
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { writeCampaignId: CAMPAIGN }, { recoveryId: RECOVERY },
    { writeCampaignId: CAMPAIGN, recoveryId: "not-a-recovery" },
    { writeCampaignId: "not-a-campaign", recoveryId: RECOVERY },
  ])("fails closed on incomplete or malformed successor policy %j", async invalid => {
    const h = harness("live", "bubpa_shop189");
    h.setCap(invalid);
    expect(await h.service.status(true)).toMatchObject({ cap: null, canPrepare: false });
    await expect(h.service.prepare(OWNER, PREPARE)).rejects.toMatchObject({ code: "BUDGET_CAP_UNAVAILABLE" });
    expect(h.rows.size).toBe(0);
    expect(h.adapters.acquireLease).not.toHaveBeenCalled();
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
  });

  it("passes the successor as the fourth lease argument for manual work and preserves legacy call shape otherwise", async () => {
    const recovered = harness("live", "bubpa_shop189");
    recovered.setCap({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY });
    const p = await recovered.service.prepare(OWNER, PREPARE);
    expect(await recovered.confirm(p.operationId)).toMatchObject({ status: "APPLIED_VERIFIED" });
    expect(recovered.adapters.acquireLease.mock.calls).toEqual([[p.operationId, 3, undefined, CAMPAIGN]]);
    expect(recovered.adapters.dispatch).toHaveBeenCalledWith(expect.objectContaining({ campaignId: CAMPAIGN, source: "manual" }));
    const normal = harness("live", "bubpa_shop189"), other = await normal.service.prepare(OWNER, PREPARE);
    expect(await normal.confirm(other.operationId)).toMatchObject({ status: "APPLIED_VERIFIED" });
    expect(normal.adapters.acquireLease.mock.calls).toEqual([[other.operationId, 3]]);
  });

  it("passes the whole-baht Auto proof and exact fourth campaign argument without inheriting old operation authority", async () => {
    const h = harness("live", "bubpa_shop189"), target = 144_000;
    h.setCap({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY, autoLineReady: true });
    h.setContext({ deliveryVerified: true, liveDeliveryState: "LIVE", liveSessionId: OTHER_CAMPAIGN,
      liveSessionStartedAt: "2026-06-09T03:00:00.000Z" });
    h.adapters.dispatch.mockResolvedValueOnce({ outcome: "APPLIED_VERIFIED", observedBudgetMinor: target, observedFingerprint: "b".repeat(64) });
    const p = await h.service.prepare(OWNER, { ...PREPARE, targetBudgetMinor: target }, "auto");
    expect(await h.service.confirm(OWNER, { operationId: p.operationId, nativeAutoOff: true, noConcurrentChanges: true,
      evidenceMode: LIVE_ROOM_SPEND_TREND }, async () => true, async () => true, "ceil-baht")).toMatchObject({ status: "APPLIED_VERIFIED" });
    expect(h.adapters.acquireLease.mock.calls).toEqual([[p.operationId, 3,
      { previousBudgetMinor: CURRENT, targetBudgetMinor: target, rounding: "ceil-baht" }, CAMPAIGN]]);
    expect(h.adapters.finishLease).toHaveBeenCalledWith(p.operationId, "APPLIED_VERIFIED");
  });

  it.each([
    { writeCampaignId: OTHER_CAMPAIGN, recoveryId: RECOVERY },
    { writeCampaignId: CAMPAIGN, recoveryId: OTHER_RECOVERY },
    { writeCampaignId: undefined, recoveryId: undefined },
  ])("does not dispatch if the returned lease changes the pinned recovery pair %j", async changed => {
    const h = harness("live", "bubpa_shop189");
    h.setCap({ writeCampaignId: CAMPAIGN, recoveryId: RECOVERY });
    const p = await h.service.prepare(OWNER, PREPARE);
    h.adapters.acquireLease.mockImplementationOnce(async operationId => ({ ...await h.adapters.readPolicy(), ...changed,
      locked: true, operationId, expiresAt: "2026-06-09T04:01:00.000Z" }));
    expect(await h.confirm(p.operationId)).toMatchObject({ status: "NOT_SENT" });
    expect(h.adapters.dispatch).not.toHaveBeenCalled();
    expect(h.adapters.cancelNotSent).toHaveBeenCalledWith(p.operationId, 3, CAMPAIGN);
  });
});
