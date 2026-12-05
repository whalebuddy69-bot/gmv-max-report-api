import { randomUUID } from "node:crypto";
import { allowsScheduledCreatorAuto, isContinuousCreatorBudgetScope, LIVE_ROOM_SPEND_TREND, supportsContinuousEvidence, type ContinuousEvidence } from "./creatorBudgetScope";
import { bangkokDay, CreatorReadError } from "./creatorRead.service";
import { calculateCreatorAutoBudgetTarget, previewCreatorAutoBudget } from "./creatorAutoBudget.policy";
import type { CreatorAutoBudgetRounding } from "./creatorAutoBudgetMoney";
import type { AutoBudgetOverviewState } from "./creatorAutoBudget.service";
import type { CreatorContinuousAutoBudgetClient, createCreatorContinuousAutoBudgetStore } from "./creatorContinuousAutoBudget.store";
import type { PpanAutoTickObservation, PpanAutoTickReason } from "./ppanAutoObservability.store";
import { WEB_BUDGET_CAMPAIGN_ID, WEB_BUDGET_MAX_MINOR, WEB_BUDGET_OPERATION_ID, WebBudgetError,
  type createCreatorWebBudgetService, type WebBudgetAdapters, type WebBudgetContext, type WebBudgetPolicy, type WebBudgetPreArmContext, type WebBudgetRoomEvidence, type WebBudgetStore } from "./creatorWebBudget.service";

type Sessions = ReturnType<typeof createCreatorContinuousAutoBudgetStore>;
type Session = NonNullable<Awaited<ReturnType<Sessions["getLatest"]>>>;
type CheckOutcome = "CHECK_FAILED" | "CHECK_VERIFIED" | "NORMAL_HOLD";
export interface CreatorAutoCheckObservation {
  sessionId: string;
  ownerId: number;
  authorizedAt: string;
  checkedAt: string;
  outcome: CheckOutcome;
}
type EvidenceMode = ContinuousEvidence;
type ArmInput = { expectedCampaignId: string; expectedBudgetMinor: number; expectedPolicyRevision: number } & (
  { expectedLiveSessionId: string | null; nativeAutoOff: true; noConcurrentChanges: true; evidenceMode?: typeof LIVE_ROOM_SPEND_TREND; autoDetectLive?: true; allowExhaustedRecovery?: true; keepAutoAcrossRooms?: true; followCampaigns?: true } |
  { evidenceMode: "spend-trend"; expectedLiveSessionId?: never; nativeAutoOff?: never; noConcurrentChanges?: never; autoDetectLive?: never; allowExhaustedRecovery?: never; keepAutoAcrossRooms?: never; followCampaigns?: never });
type Mode = "disabled" | "shadow" | "live";
const unavailable = () => new WebBudgetError("AUTO_BUDGET_NOT_READY", 409, "ข้อมูลสำหรับเปิด Auto ยังไม่ครบ จึงยังไม่ส่งคำสั่งจริง");
const CLIENT = "punpan_020" as const;
const POLICY_FRESH_MS = 20_000;
const policyPinsCampaign = (policy: WebBudgetPolicy) => policy.writeCampaignId !== undefined || policy.recoveryId !== undefined;
function campaignSelectionAmbiguous(error: unknown) {
  return error instanceof CreatorReadError && error.code === "MULTIPLE_ENABLED_CAMPAIGNS_REVIEW_REQUIRED";
}
function instant(value: unknown) {
  if (typeof value !== "string") return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : NaN;
}
function freshContext(ctx: Pick<WebBudgetContext, "observedAt" | "reportingDate">, at: Date) {
  const readAt = instant(ctx.observedAt), age = at.getTime() - readAt;
  return age >= 0 && age <= 30_000 && ctx.reportingDate === bangkokDay(at) && bangkokDay(new Date(readAt)) === ctx.reportingDate;
}
function hasRoom<T extends WebBudgetRoomEvidence>(ctx: T): ctx is T & { liveSessionId: string } {
  return ctx.liveDeliveryState === "LIVE" && ctx.deliveryVerified === true && typeof ctx.liveSessionId === "string" && WEB_BUDGET_CAMPAIGN_ID.test(ctx.liveSessionId);
}
function spendReady(ctx: WebBudgetContext, at: Date, after?: string | null) {
  const watermark = instant(ctx.providerSpendObservedAt), age = at.getTime() - watermark;
  return age >= 0 && age <= 5 * 60_000 && watermark <= instant(ctx.observedAt) &&
    bangkokDay(new Date(watermark)) === ctx.reportingDate && (!after || watermark > instant(after));
}
const verifiedEnded = (ctx: WebBudgetRoomEvidence) => ctx.deliveryVerified === true && ctx.liveDeliveryState === "NOT_LIVE";
function confirmedExhaustion(ctx: WebBudgetContext, priorIncrease: boolean) {
  // This is the exact campaign's delivery state, never advertiser balance.
  if (ctx.campaignDeliveryStatus === "CAMPAIGN_BUDGET_EXHAUSTED") {
    // After a verified increase, a lingering provider flag may still refer
    // to the old amount. The new amount must actually be used up.
    return ctx.spendMinor >= ctx.budgetMinor || (!priorIncrease && ctx.spendMinor * 5 >= ctx.budgetMinor * 4);
  }
  // Some exact LIVE GMV Max list responses omit secondary_status entirely.
  // Without that signal, a room more than a day old must still prove rising
  // spend. A stale unfinished-room marker alone cannot recover a flat budget.
  const roomAge = instant(ctx.observedAt) - instant(ctx.liveSessionStartedAt);
  return (ctx.campaignDeliveryStatus === "ENABLED" || (ctx.campaignDeliveryStatus === undefined &&
    roomAge >= 0 && roomAge <= 86_400_000)) && ctx.spendMinor >= ctx.budgetMinor;
}
function verifiedDetectedRoom<T extends WebBudgetRoomEvidence>(ctx: T, at: Date): ctx is T & { liveSessionId: string; liveSessionStartedAt: string } {
  const launch = instant(ctx.liveSessionStartedAt);
  return hasRoom(ctx) && Number.isFinite(launch) && launch <= at.getTime();
}
function predatesWaitingAuthorization(ctx: WebBudgetContext, row: Session) {
  const launch = instant(ctx.liveSessionStartedAt), arm = instant(row.authorizedAt);
  return hasRoom(ctx) && Number.isFinite(launch) && Number.isFinite(arm) && launch < arm - 60_000;
}
function blockers(ctx: WebBudgetContext, policy: WebBudgetPolicy, fenced: boolean, at: Date, evidence: EvidenceMode, session?: Session) {
  const codes: PpanAutoTickReason[] = [];
  if (evidence === "spend-trend") {
    if (ctx.nativeAutoState !== "DISABLED" && ctx.nativeAutoState !== "UNKNOWN") codes.push("NATIVE_AUTO_CONFLICT");
    if (verifiedEnded(ctx)) codes.push("LIVE_ENDED");
  } else if (evidence === LIVE_ROOM_SPEND_TREND) {
    if (ctx.nativeAutoState !== "DISABLED" && ctx.nativeAutoState !== "UNKNOWN") codes.push("NATIVE_AUTO_CONFLICT");
    if (!hasRoom(ctx) || (session && ctx.liveSessionId !== session.liveSessionId)) codes.push("LIVE_DELIVERY_UNVERIFIED");
  } else {
    if (ctx.nativeAutoState !== "DISABLED") codes.push("NATIVE_AUTO_UNVERIFIED");
    if (!spendReady(ctx, at, session?.lastVerifiedAt)) codes.push(ctx.providerSpendObservedAt ? "SPEND_UPDATE_PENDING" : "SPEND_WATERMARK_MISSING");
    if (!hasRoom(ctx)) codes.push("LIVE_DELIVERY_UNVERIFIED");
  }
  if (policy.autoLineReady !== true) codes.push("LINE_NOT_READY");
  if (fenced || policy.locked) codes.push("WRITE_LOCKED");
  return codes;
}
function canStart(ctx: WebBudgetContext, policy: WebBudgetPolicy, fenced: boolean, at: Date, evidence: EvidenceMode, rounding?: CreatorAutoBudgetRounding) {
  if (blockers(ctx, policy, fenced, at, evidence).length) return false;
  const result = previewCreatorAutoBudget({ now: at, context: ctx, policy, rounding });
  if (result.status === "WOULD_INCREASE") return true;
  if (result.status !== "BELOW_THRESHOLD") return false;
  const next = calculateCreatorAutoBudgetTarget(ctx.budgetMinor, rounding);
  return next !== null && next <= BigInt(policy.campaignCapMinor) &&
    next + BigInt(ctx.aggregateSpendMinor - ctx.spendMinor) <= BigInt(policy.clientDailyCapMinor);
}

const validAmount = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= WEB_BUDGET_MAX_MINOR;
const validSettingsFingerprint = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function persistentSettingsHold(ctx: Pick<WebBudgetPreArmContext, "settingsFingerprint" | "nonRoiSettingsFingerprint">, row?: Session | null) {
  if (!validSettingsFingerprint(ctx.settingsFingerprint) || !validSettingsFingerprint(ctx.nonRoiSettingsFingerprint)) return "CONTEXT_UNAVAILABLE";
  if (!row?.keepAutoAcrossRooms) return null;
  // Older armed sessions only pinned the ROI-inclusive hash. Never establish
  // the new baseline from changed, unverifiable settings for those sessions.
  if (row.baselineNonRoiSettingsFingerprint === undefined) {
    return ctx.settingsFingerprint === row.baselineSettingsFingerprint ? null : "AUTO_BASELINE_REVIEW";
  }
  return ctx.nonRoiSettingsFingerprint === row.baselineNonRoiSettingsFingerprint ? null : "CAMPAIGN_SETTINGS_CHANGED";
}
function validPolicyAmounts(policy: WebBudgetPolicy) {
  return validAmount(policy.campaignCapMinor) && validAmount(policy.clientDailyCapMinor) && Number.isSafeInteger(policy.revision) &&
    policy.revision > 0;
}
function freshPolicy(policy: WebBudgetPolicy, at: Date) {
  const age = at.getTime() - instant(policy.readAt);
  return validPolicyAmounts(policy) && age >= 0 && age <= POLICY_FRESH_MS;
}
function validScheduledContext(ctx: WebBudgetPreArmContext, campaignId: string, at: Date) {
  const start = instant(ctx.scheduleStartAt), end = ctx.scheduleEndAt === null ? Infinity : instant(ctx.scheduleEndAt);
  return ctx.campaignId === campaignId && freshContext(ctx, at) && validAmount(ctx.budgetMinor) && /^[0-9a-f]{64}$/.test(ctx.fingerprint) &&
    Number.isFinite(start) && end > start && end > at.getTime();
}
function scheduledBlockers(ctx: WebBudgetPreArmContext, policy: WebBudgetPolicy, fenced: boolean, at: Date, rounding?: CreatorAutoBudgetRounding): string[] {
  const reasons: string[] = [];
  const target = calculateCreatorAutoBudgetTarget(ctx.budgetMinor, rounding);
  if (!freshPolicy(policy, at)) reasons.push("CONTEXT_UNAVAILABLE");
  else if (target !== null && target > BigInt(Math.min(policy.campaignCapMinor, policy.clientDailyCapMinor))) reasons.push("SCHEDULED_CAP_TOO_LOW");
  if (target === null) reasons.push("SCHEDULED_TARGET_NOT_EXACT");
  if (ctx.nativeAutoState !== "DISABLED" && ctx.nativeAutoState !== "UNKNOWN") reasons.push("NATIVE_AUTO_CONFLICT");
  if (policy.autoLineReady !== true) reasons.push("LINE_NOT_READY");
  if (fenced || policy.locked) reasons.push("WRITE_LOCKED");
  return reasons;
}

export function createCreatorContinuousAutoBudgetService({ mode, discover, discoverFresh, adapters, sessions, writer, ledger, recheckOwner, legacyBusy, observeTick, observeCheckHealth,
  clientId = CLIENT, evidenceMode = () => "verified-room", scheduledLive, now = () => new Date() }: {
  mode: () => Mode; discover: () => Promise<string | null>; discoverFresh?: () => Promise<string | null>; adapters: WebBudgetAdapters; sessions: Sessions;
  writer: ReturnType<typeof createCreatorWebBudgetService>; ledger: WebBudgetStore;
  recheckOwner: (id: number, authorizedAt: string) => Promise<boolean>; legacyBusy: () => Promise<boolean>;
  observeTick?: (event: PpanAutoTickObservation) => Promise<unknown>;
  observeCheckHealth?: (event: CreatorAutoCheckObservation) => Promise<unknown>;
  clientId?: CreatorContinuousAutoBudgetClient; evidenceMode?: () => EvidenceMode; scheduledLive?: () => boolean; now?: () => Date;
}) {
  if (!isContinuousCreatorBudgetScope(clientId)) throw new Error("CREATOR_CONTINUOUS_AUTO_SCOPE_UNSUPPORTED");
  const roundingFor = (evidence: EvidenceMode, persistent?: boolean): CreatorAutoBudgetRounding | undefined =>
    persistent === true && evidence === LIVE_ROOM_SPEND_TREND ? "ceil-baht" : clientId === CLIENT ? "floor-satang" : undefined;
  const canWaitForLive = () => allowsScheduledCreatorAuto(clientId) && !!adapters.readPreArmContext &&
    (scheduledLive ? scheduledLive() : evidenceMode() === LIVE_ROOM_SPEND_TREND && mode() === "live");
  const allowedEvidence = (evidence: EvidenceMode) => (mode() === "live" && evidenceMode() === evidence) ||
    (evidence === LIVE_ROOM_SPEND_TREND && canWaitForLive());
  const waiting = (row: Session | null | undefined) => row?.status === "ACTIVE" && !row.operationId && row.liveSessionId === null && row.evidenceMode === LIVE_ROOM_SPEND_TREND;
  const canAutoDetect = () => canWaitForLive() && !!adapters.readAutoDetectContext && !!adapters.readScheduledLiveContext;
  const canFollowCampaigns = () => canAutoDetect() && typeof adapters.isPreviousCampaignInactive === "function";
  // Standing, owner-armed persistent Auto follows the Creator, not a single
  // campaign. A handoff never re-arms, changes the owner, or activates stopped grants.
  const canUseCampaignFollow = (row: Session | null | undefined): row is Session => canFollowCampaigns() && !!row &&
    row.evidenceMode === LIVE_ROOM_SPEND_TREND && row.autoDetectLive === true && row.keepAutoAcrossRooms === true &&
    row.nativeAutoOffAttested === true && row.noConcurrentChangesAttested === true && row.status === "ACTIVE" &&
    row.operationId === null && row.lastOutcome !== "OUTCOME_UNKNOWN";
  const canEnableFollow = (row: Session | null | undefined): row is Session => canUseCampaignFollow(row) && row.followCampaigns !== true;
  const preview = (ctx: WebBudgetContext, policy: WebBudgetPolicy, at: Date, rounding?: CreatorAutoBudgetRounding) =>
    previewCreatorAutoBudget({ now: at, context: ctx, policy, rounding });
  // Deliberately process-local. A restart or incomplete read requires a fresh
  // pair of minute polls; an old qualifying sample never survives a restart.
  let pulse: { key: string; at: number; spend: number; roomSpend?: number; exhausted: boolean } | undefined;
  let lastTick: { sessionId: string; at: number; reason: string; candidate?: string } | undefined;
  function observeTrend(row: Session, ctx: WebBudgetContext) {
    const timestamp = instant(ctx.observedAt), anchor = Math.max(instant(row.authorizedAt), row.lastVerifiedAt ? instant(row.lastVerifiedAt) : 0,
      row.campaignMovedAt ? instant(row.campaignMovedAt) : 0);
    const roomSpend = row.autoDetectLive ? ctx.roomSpendMinor : undefined;
    if (!Number.isFinite(anchor) || timestamp <= anchor || !Number.isSafeInteger(ctx.spendMinor) || ctx.spendMinor < 0 ||
      (row.autoDetectLive && (typeof roomSpend !== "number" || !Number.isSafeInteger(roomSpend) || roomSpend < 0))) {
      pulse = undefined;
      return null;
    }
    const key = `${row.sessionId}:${row.campaignId}:${ctx.reportingDate}:${ctx.fingerprint}:${anchor}:${row.evidenceMode === LIVE_ROOM_SPEND_TREND ? ctx.liveSessionId : ""}:${row.autoDetectLive ? ctx.liveSessionStartedAt : ""}`;
    const previous = pulse, gap = previous ? timestamp - previous.at : NaN;
    if (previous?.key === key && gap >= 0 && gap < 40_000 && ctx.spendMinor >= previous.spend &&
      (!row.autoDetectLive || (roomSpend ?? -1) >= (previous.roomSpend ?? Infinity))) return null;
    const exhausted = row.allowExhaustedRecovery === true && confirmedExhaustion(ctx, row.lastVerifiedAt !== null);
    pulse = { key, at: timestamp, spend: ctx.spendMinor, roomSpend, exhausted };
    if (previous?.key !== key || gap < 40_000 || gap > 95_000) return null;
    if (ctx.spendMinor > previous.spend && (!row.autoDetectLive || (roomSpend ?? -1) > (previous.roomSpend ?? Infinity))) {
      return { ...previous, kind: "rising" as const };
    }
    // Full-budget recovery is not the ordinary 80% trigger. Two fresh,
    // same-day reads must both verify exhaustion of this campaign budget;
    // real, nondecreasing cost for its same verified room corroborates it.
    if (row.autoDetectLive && row.allowExhaustedRecovery && previous.exhausted && exhausted && ctx.spendMinor >= previous.spend &&
      (previous.roomSpend ?? 0) > 0 && (roomSpend ?? -1) >= (previous.roomSpend ?? Infinity)) {
      return { ...previous, kind: "exhausted" as const };
    }
    return null;
  }
  async function readWithPolicy<T extends WebBudgetContext | WebBudgetPreArmContext | null>(campaignId: string, contextRead: Promise<T>) {
    const [context, policy, fenced] = await Promise.all([contextRead, adapters.readPolicy(), ledger.hasFence(campaignId)]);
    const initial = { context, policy, fenced };
    const at = now(), policyAt = instant(policy.readAt);
    const matchingPin = (value: WebBudgetPolicy) => value.writeCampaignId === undefined
      ? value.recoveryId === undefined : value.writeCampaignId === campaignId && typeof value.recoveryId === "string" &&
        WEB_BUDGET_OPERATION_ID.test(value.recoveryId);
    // A slow, independently valid TikTok response must not make an otherwise
    // usable cap stale. Retry neither provider evidence nor a known lock.
    if (!context || context.campaignId !== campaignId || !freshContext(context, at) ||
      policy.locked !== false || fenced !== false || !validPolicyAmounts(policy) || !matchingPin(policy) ||
      !Number.isFinite(policyAt) || at.getTime() - policyAt <= POLICY_FRESH_MS) return initial;
    try {
      const [latest, latestFence] = await Promise.all([adapters.readPolicy(), ledger.hasFence(campaignId)]);
      const checkedAt = now();
      if (freshPolicy(latest, checkedAt) && freshContext(context, checkedAt) && instant(latest.readAt) > policyAt &&
        typeof latest.locked === "boolean" && typeof latestFence === "boolean" && matchingPin(latest) &&
        (policy.recoveryId === undefined || latest.recoveryId === policy.recoveryId) && latest.revision >= policy.revision &&
        (latest.revision !== policy.revision || (latest.campaignCapMinor === policy.campaignCapMinor &&
          latest.clientDailyCapMinor === policy.clientDailyCapMinor))) return { context, policy: latest, fenced: latestFence };
    } catch { /* The original stale policy remains unusable for this check. */ }
    // Keep the original freshness timestamp. Do not re-read TikTok, and do not
    // throw here to force the context fallback into another round of GETs.
    return initial;
  }
  async function read(campaignId: string, evidence: EvidenceMode, expectedLiveSessionId?: string, autoDetectLive?: true) {
    if (autoDetectLive && !adapters.readScheduledLiveContext) throw unavailable();
    const readContext = evidence === LIVE_ROOM_SPEND_TREND && adapters.readScheduledLiveContext
      ? autoDetectLive ? adapters.readScheduledLiveContext(campaignId, expectedLiveSessionId, true)
        : adapters.readScheduledLiveContext(campaignId, expectedLiveSessionId) : adapters.readContext(campaignId);
    return readWithPolicy(campaignId, readContext);
  }
  async function readScheduled(campaignId: string) {
    return readWithPolicy(campaignId, adapters.readPreArmContext!(campaignId));
  }
  async function readDetected(campaignId: string, expectedLiveSessionId?: string) {
    if (!adapters.readAutoDetectContext) throw unavailable();
    return readWithPolicy(campaignId, adapters.readAutoDetectContext(campaignId, expectedLiveSessionId));
  }

  async function followVerifiedCampaign(row: Session, campaign: string) {
    const hold = (reason: PpanAutoTickReason, detail = reason as string, outcome: CheckOutcome = "NORMAL_HOLD") => ({
      reason, detail, outcome, readAt: null as string | null,
    });
    if (!canUseCampaignFollow(row) || !WEB_BUDGET_CAMPAIGN_ID.test(campaign) || campaign === row.campaignId) {
      return hold("CONTEXT_UNAVAILABLE", "CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    }
    const oldInactive = await adapters.isPreviousCampaignInactive!(row.campaignId, campaign);
    if (oldInactive === false)
      return hold("CAMPAIGN_ENDED", "CAMPAIGN_FOLLOW_WAITING_OLD");
    if (oldInactive !== true) return hold("CONTEXT_UNAVAILABLE", "CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    // The authoritative inventory may have changed since the first poll. Read
    // it independently, before taking the final short-lived exact cap snapshot.
    try {
      if (await (discoverFresh ?? discover)() !== campaign) return hold("CAMPAIGN_ENDED", "CAMPAIGN_FOLLOW_WAITING");
    } catch (error) {
      if (campaignSelectionAmbiguous(error)) return hold("CAMPAIGN_ENDED", "CAMPAIGN_FOLLOW_AMBIGUOUS");
      throw error;
    }
    const { context, policy, fenced } = await readScheduled(campaign);
    if (policyPinsCampaign(policy)) return hold("WRITE_LOCKED", "CAMPAIGN_FOLLOW_POLICY_PINNED");
    if (fenced !== false || policy.locked !== false) return hold("WRITE_LOCKED");
    if (!context || !validScheduledContext(context, campaign, now()) || !freshPolicy(policy, now()))
      return hold("CONTEXT_UNAVAILABLE", "CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    const { settingsFingerprint, nonRoiSettingsFingerprint } = context;
    if (!validSettingsFingerprint(settingsFingerprint) || !validSettingsFingerprint(nonRoiSettingsFingerprint))
      return hold("CONTEXT_UNAVAILABLE", "CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    if (context.nativeAutoState !== "DISABLED" && context.nativeAutoState !== "UNKNOWN") return hold("NATIVE_AUTO_CONFLICT");
    // A valid but too-low cap or an unavailable LINE delivery path should not
    // keep Auto on the retired campaign. Actual budget writes still enforce both.
    if (await ledger.hasFence(row.campaignId) !== false || await ledger.hasFence(campaign) !== false) return hold("WRITE_LOCKED");
    if (await legacyBusy()) return hold("LEGACY_BUSY");
    if (!await recheckOwner(row.ownerId, row.authorizedAt)) {
      await sessions.stop(row.ownerId, row.sessionId, "AUTHORITY_REVOKED");
      return hold("AUTHORITY_REVOKED");
    }
    const at = now();
    if (!canFollowCampaigns() || !allowedEvidence(LIVE_ROOM_SPEND_TREND))
      return hold("AUTO_DISABLED");
    if (!validScheduledContext(context, campaign, at) || !freshPolicy(policy, at))
      return hold("CONTEXT_UNAVAILABLE", "CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    // Only persist the new binding. No operation/lease/TikTok write on this
    // tick. The next tick verifies the room anew before collecting spend.
    const moved = await sessions.moveToCampaign(row, { campaignId: campaign, budgetMinor: context.budgetMinor,
      fingerprint: context.fingerprint, settingsFingerprint, nonRoiSettingsFingerprint, policyRevision: policy.revision });
    return moved ? { ...hold("BASELINE_ADOPTED", "CAMPAIGN_FOLLOW_MOVED"), readAt: context.observedAt }
      : hold("WRITE_LOCKED");
  }

  async function trackPersistent(row: Session, campaign: string) {
    // Discover the sole corroborated current room without filtering it out
    // merely because the prior room changed. A missing report does not end it.
    const full = await read(campaign, LIVE_ROOM_SPEND_TREND, undefined, true).catch(() => null);
    const checked = full ?? await readDetected(campaign);
    const { context, policy, fenced } = checked, at = now();
    const hold = (reason: PpanAutoTickReason, readOutcome: CheckOutcome, detail?: string,
      firstSample?: { row: Session; context: WebBudgetContext }) => ({ full: null, reason, detail, readOutcome, firstSample });
    if (!context) return hold("CAMPAIGN_ENDED", "NORMAL_HOLD", "CAMPAIGN_NOT_VISIBLE");
    if (context.campaignId !== campaign || !freshContext(context, at) || !validAmount(context.budgetMinor) ||
      !validSettingsFingerprint(context.fingerprint) || !freshPolicy(policy, at)) return hold("CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    if (context.nativeAutoState !== "DISABLED" && context.nativeAutoState !== "UNKNOWN") return hold("NATIVE_AUTO_CONFLICT", "NORMAL_HOLD");
    const { settingsFingerprint, nonRoiSettingsFingerprint } = context;
    if (!validSettingsFingerprint(settingsFingerprint) || !validSettingsFingerprint(nonRoiSettingsFingerprint)) return hold("CONTEXT_UNAVAILABLE", "CHECK_FAILED");
    const settingsHold = persistentSettingsHold(context, row);
    if (settingsHold) return hold("BASELINE_CHANGED", "NORMAL_HOLD", settingsHold);
    if (fenced || policy.locked) return hold("WRITE_LOCKED", "NORMAL_HOLD");
    let room = row.liveSessionId, start = row.lastBoundRoomStartedAt;
    const current = verifiedDetectedRoom(context, at) ? context : null;
    let knownIdle = context.roomReportEmpty === true || verifiedEnded(context) ||
      ("scheduleStartAt" in context && instant(context.scheduleStartAt) > at.getTime());
    if (current && current.liveSessionId === room && current.liveSessionStartedAt !== start) return hold("LIVE_DELIVERY_UNVERIFIED", "CHECK_FAILED");
    if (current && current.liveSessionId !== room) {
      // Do not re-attach to a previously ended room or go back to an earlier
      // room just because TikTok is momentarily serving an old report.
      if (start && instant(current.liveSessionStartedAt) <= instant(start)) return hold("LIVE_DELIVERY_UNVERIFIED", "CHECK_FAILED");
      room = current.liveSessionId;
      start = current.liveSessionStartedAt;
    } else if (!current && room) {
      // An unscoped END-only report can be about some other room. Only an
      // END scoped to the durable room ID is allowed to detach it.
      const prior = await readDetected(campaign, room).catch(() => null);
      if (prior?.context && validScheduledContext(prior.context, campaign, now()) &&
        prior.context.fingerprint === context.fingerprint && prior.context.settingsFingerprint === context.settingsFingerprint &&
        verifiedEnded(prior.context)) { room = null; knownIdle = true; }
    }
    const readOutcome: CheckOutcome = current ? (full && typeof current.roomSpendMinor === "number" &&
      Number.isSafeInteger(current.roomSpendMinor) && current.roomSpendMinor >= 0 ? "CHECK_VERIFIED" : "CHECK_FAILED")
      : knownIdle ? "NORMAL_HOLD" : "CHECK_FAILED";
    if (room !== row.liveSessionId || start !== row.lastBoundRoomStartedAt || context.budgetMinor !== row.baselineBudgetMinor ||
      context.fingerprint !== row.baselineFingerprint || policy.revision !== row.policyRevision ||
      settingsFingerprint !== row.baselineSettingsFingerprint || nonRoiSettingsFingerprint !== row.baselineNonRoiSettingsFingerprint) {
      const advanced = await sessions.advanceContinuousSession(row, { liveSessionId: room, lastBoundRoomStartedAt: start,
        budgetMinor: context.budgetMinor, fingerprint: context.fingerprint, settingsFingerprint,
        nonRoiSettingsFingerprint, policyRevision: policy.revision });
      const firstSample = advanced && row.campaignMovedAt && row.liveSessionId === null && !row.lastBoundRoomStartedAt &&
        full && current && readOutcome === "CHECK_VERIFIED" ? { row: advanced, context: full.context } : undefined;
      return advanced ? hold(room ? "SPEND_UPDATE_PENDING" : "LIVE_DELIVERY_UNVERIFIED", readOutcome, undefined, firstSample)
        : hold("WRITE_LOCKED", "NORMAL_HOLD");
    }
    if (!current || !room || !full || readOutcome === "CHECK_FAILED") return hold(current ? "SPEND_UPDATE_PENDING" : "LIVE_DELIVERY_UNVERIFIED", readOutcome);
    return { full, reason: "SPEND_UPDATE_PENDING" as const, detail: undefined, readOutcome };
  }

  async function status(operator: boolean, ownerId?: number, view?: "summary" | "detect-live") {
    const currentMode = canWaitForLive() ? "live" : mode();
    const readOwnerState = operator && (view !== "summary" || (typeof ownerId === "number" && Number.isSafeInteger(ownerId) && ownerId > 0));
    const state = readOwnerState ? await sessions.getLatest().then(row => ({ row, ok: true })).catch(() => ({ row: null, ok: false })) : { row: null, ok: false };
    const row = state.row, own = row?.ownerId === ownerId ? row : null;
    const visible = view === "summary" ? own : row;
    const evidence = visible && visible.status !== "STOPPED" ? visible.evidenceMode ?? "verified-room" : evidenceMode();
    const ownStatus = own?.status === "ACTIVE" ? (own.operationId ? "SENDING" : "ARMED") : own?.status;
    const recentTick = own && ownStatus === "ARMED" && own.keepAutoAcrossRooms && lastTick?.sessionId === own.sessionId &&
      now().getTime() - lastTick.at <= 180_000 ? lastTick.reason : null;
    const continuousSession = own && ownStatus ? { sessionId: own.sessionId, status: ownStatus,
      startedAt: own.authorizedAt, reason: own.stopReason ?? (own.lastOutcome === "OUTCOME_UNKNOWN" ? own.lastOutcome : recentTick),
      ...(waiting(own) ? { waitingForLive: true as const } : {}), ...(own.autoDetectLive ? { autoDetectLive: true as const } : {}),
      ...(own.allowExhaustedRecovery ? { allowExhaustedRecovery: true as const } : {}),
      ...(own.keepAutoAcrossRooms ? { keepAutoAcrossRooms: true as const } : {}),
      ...(own.followCampaigns === true || canUseCampaignFollow(own) ? { followCampaigns: true as const, campaignId: own.campaignId,
        ...(own.previousCampaignId && own.campaignMovedAt ? { previousCampaignId: own.previousCampaignId, campaignMovedAt: own.campaignMovedAt } : {}) } : {}) } : null;
    const base = { clientId, strategy: "continuous" as const, mode: currentMode, grant: null, continuousSession,
      ...(evidence !== "verified-room" ? { evidenceMode: evidence } : {}),
      canStop: !!own && own.status !== "STOPPED" };
    if (view === "summary") {
      let overviewState: AutoBudgetOverviewState = null;
      if (state.ok && (!row || own)) {
        if (own?.status === "BLOCKED" || (own?.operationId && own.lastOutcome === "OUTCOME_UNKNOWN")) overviewState = "blocked";
        else if (own?.operationId) overviewState = "pending";
        else if (own?.status === "ACTIVE") overviewState = currentMode === "live" ? "on" : "blocked";
        else overviewState = "off";
      }
      return { ...base, canArm: false, preview: null, blockers: [], overviewState };
    }
    if (currentMode === "disabled") return { ...base, canArm: false, preview: null, blockers: [] };
    try {
      const campaign = await discover();
      if (view === "detect-live" && campaign &&
        own?.status === "ACTIVE" && own.keepAutoAcrossRooms && !own.operationId && campaign !== own.campaignId &&
        WEB_BUDGET_CAMPAIGN_ID.test(campaign) && WEB_BUDGET_CAMPAIGN_ID.test(own.campaignId)) {
        const following = canUseCampaignFollow(own);
        const detail = following && lastTick?.candidate === campaign && recentTick && recentTick !== "CAMPAIGN_FOLLOW_WAITING" ? [recentTick] : [];
        return { ...base, canArm: false, preview: null, blockers: following ? ["CAMPAIGN_FOLLOW_WAITING", ...detail] : ["CAMPAIGN_CHANGED"],
          campaignChange: { previousCampaignId: own.campaignId, currentCampaignId: campaign } };
      }
      if (!campaign || (own?.status === "ACTIVE" && own.keepAutoAcrossRooms && campaign !== own.campaignId)) {
        return { ...base, canArm: false, preview: null, blockers: ["CAMPAIGN_NOT_VISIBLE"] };
      }
      const canRequest = currentMode === "live" && operator && state.ok && (!row || (row.status === "STOPPED" && !row.operationId));
      if (view === "detect-live" && canAutoDetect() && (canRequest || (own?.status === "ACTIVE" && (own.autoDetectLive || waiting(own))))) {
        const rounding = roundingFor(LIVE_ROOM_SPEND_TREND, own?.status !== "ACTIVE" || own.keepAutoAcrossRooms === true);
        const boundRoom = own?.status === "ACTIVE" ? own.liveSessionId ?? undefined : undefined;
        const exact = await read(campaign, LIVE_ROOM_SPEND_TREND, boundRoom, true).catch(() => null);
        const at = now();
        const expected = (ctx: WebBudgetRoomEvidence) => !boundRoom || boundRoom === ctx.liveSessionId;
        if (exact && freshContext(exact.context, at) && verifiedDetectedRoom(exact.context, at) && expected(exact.context)) {
          const { context, policy, fenced } = exact;
          const verdict = preview(context, policy, at, rounding);
          const reasons: string[] = blockers(context, policy, fenced, at, LIVE_ROOM_SPEND_TREND);
          const settingsHold = persistentSettingsHold(context, own?.status === "ACTIVE" ? own : null);
          if (settingsHold) reasons.push(settingsHold);
          if (boundRoom && verdict.status === "WOULD_INCREASE" && !reasons.length) reasons.push("SPEND_TREND_PENDING");
          return { ...base, evidenceMode: LIVE_ROOM_SPEND_TREND,
            canArm: canRequest && !reasons.length && canStart(context, policy, fenced, at, LIVE_ROOM_SPEND_TREND, rounding) && !await legacyBusy(), blockers: reasons,
            preview: { status: verdict.status, autoDetectLive: true as const, allowExhaustedRecovery: true as const, keepAutoAcrossRooms: true as const, campaignId: campaign, currentBudgetMinor: context.budgetMinor,
              ...(canRequest && canFollowCampaigns() && !policyPinsCampaign(policy) ? { followCampaigns: true as const } : {}),
              liveSessionId: context.liveSessionId, liveSessionStartedAt: context.liveSessionStartedAt, spendMinor: context.spendMinor, policyRevision: policy.revision,
              thresholdMinor: Number((BigInt(context.budgetMinor) * 8n + 9n) / 10n), targetBudgetMinor: verdict.status === "WOULD_INCREASE" ? verdict.targetBudgetMinor : null,
              projectedClientSpendMinor: verdict.status === "WOULD_INCREASE" ? verdict.projectedClientSpendMinor : null, observedAt: context.observedAt } };
        }
        const { context, policy, fenced } = await readDetected(campaign, boundRoom), checkedAt = now();
        if (!context || !validScheduledContext(context, campaign, checkedAt)) return { ...base, canArm: false, preview: null, blockers: ["CONTEXT_UNAVAILABLE"] };
        const reasons = scheduledBlockers(context, policy, fenced, checkedAt, rounding);
        const settingsHold = persistentSettingsHold(context, own?.status === "ACTIVE" ? own : null);
        if (settingsHold && !reasons.includes(settingsHold)) reasons.push(settingsHold);
        const matched = verifiedDetectedRoom(context, checkedAt) && expected(context) ? context : null;
        if (!matched && boundRoom) reasons.push("LIVE_DELIVERY_UNVERIFIED");
        if (!matched && context.roomEvidenceIssue === "STALE_ONGOING" && !canRequest) reasons.push("LIVE_ROOM_REPORT_STALE");
        return { ...base, evidenceMode: LIVE_ROOM_SPEND_TREND, canArm: canRequest && !reasons.length && !await legacyBusy(), blockers: reasons,
          preview: { ...(matched ? { status: "LIVE_WAITING_FOR_SPEND", liveSessionId: matched.liveSessionId, liveSessionStartedAt: matched.liveSessionStartedAt }
            : { status: "WAITING_FOR_LIVE", waitingForLive: true as const, liveSessionId: null }),
            autoDetectLive: true as const, allowExhaustedRecovery: true as const, keepAutoAcrossRooms: true as const, campaignId: campaign, currentBudgetMinor: context.budgetMinor, spendMinor: null,
            ...(canRequest && canFollowCampaigns() && !policyPinsCampaign(policy) ? { followCampaigns: true as const } : {}),
            policyRevision: policy.revision, thresholdMinor: Number((BigInt(context.budgetMinor) * 8n + 9n) / 10n), targetBudgetMinor: null,
            projectedClientSpendMinor: null, observedAt: context.observedAt } };
      }
      const canReadScheduled = canWaitForLive() && (canRequest || waiting(own));
      // When offering the new authorization, do not equate historical spend with
      // a current room. Existing spend-trend rounds keep their original reads.
      const full = await read(campaign, canReadScheduled ? LIVE_ROOM_SPEND_TREND : evidence,
        row?.status === "ACTIVE" ? row.liveSessionId ?? undefined : undefined)
        .catch(error => { if (!canReadScheduled) throw error; return null; });
      if (canReadScheduled && (!full || !hasRoom(full.context) || waiting(own))) {
        const { context, policy, fenced } = await readScheduled(campaign), at = now();
        if (!context || !validScheduledContext(context, campaign, at)) return { ...base, canArm: false, preview: null, blockers: ["CONTEXT_UNAVAILABLE"] };
        const reasons = scheduledBlockers(context, policy, fenced, at, roundingFor(LIVE_ROOM_SPEND_TREND, own?.keepAutoAcrossRooms));
        if (own && waiting(own) && full) {
          if (full.context.roomEvidenceIssue === "STALE_ONGOING") reasons.push("LIVE_ROOM_REPORT_STALE");
          else if (predatesWaitingAuthorization(full.context, own)) reasons.push("LIVE_ROOM_PREDATES_AUTO");
        }
        return { ...base, evidenceMode: LIVE_ROOM_SPEND_TREND, canArm: canRequest && !reasons.length && !await legacyBusy(), blockers: reasons,
          preview: { status: "WAITING_FOR_LIVE", waitingForLive: true as const, campaignId: campaign, currentBudgetMinor: context.budgetMinor,
            liveSessionId: null, spendMinor: null, policyRevision: policy.revision, thresholdMinor: Number((BigInt(context.budgetMinor) * 8n + 9n) / 10n),
            targetBudgetMinor: null, projectedClientSpendMinor: null, observedAt: context.observedAt } };
      }
      if (!full) throw unavailable();
      const { context, policy, fenced } = full, at = now();
      const selected = canRequest && !allowedEvidence(evidence) && canReadScheduled ? LIVE_ROOM_SPEND_TREND : evidence;
      const rounding = roundingFor(selected, own?.status === "ACTIVE" && own.keepAutoAcrossRooms);
      const verdict = preview(context, policy, at, rounding);
      const canArm = canRequest && allowedEvidence(selected) &&
        canStart(context, policy, fenced, at, selected, rounding) && !await legacyBusy();
      const reasons = blockers(context, policy, fenced, at, selected, row?.status === "ACTIVE" ? row : undefined);
      if (selected !== "verified-room" && row?.status === "ACTIVE" && !row.operationId && verdict.status === "WOULD_INCREASE" && !reasons.length) reasons.push("SPEND_TREND_PENDING");
      return { ...base, ...(selected !== "verified-room" ? { evidenceMode: selected } : {}), canArm, preview: { status: verdict.status, campaignId: context.campaignId, currentBudgetMinor: context.budgetMinor,
        liveSessionId: hasRoom(context) ? context.liveSessionId : null,
        spendMinor: context.spendMinor, policyRevision: policy.revision, thresholdMinor: Number((BigInt(context.budgetMinor) * 8n + 9n) / 10n),
        targetBudgetMinor: verdict.status === "WOULD_INCREASE" ? verdict.targetBudgetMinor : null,
        projectedClientSpendMinor: verdict.status === "WOULD_INCREASE" ? verdict.projectedClientSpendMinor : null,
        observedAt: context.observedAt }, blockers: reasons };
    } catch (error) { return { ...base, canArm: false, preview: null,
      blockers: [canUseCampaignFollow(own) && campaignSelectionAmbiguous(error) ? "CAMPAIGN_FOLLOW_AMBIGUOUS" : "CONTEXT_UNAVAILABLE"] }; }
  }

  async function arm(ownerId: number, input: ArmInput, recheckOperator: () => Promise<boolean>) {
    const evidence = input.evidenceMode === LIVE_ROOM_SPEND_TREND ? LIVE_ROOM_SPEND_TREND : evidenceMode();
    const trend = input.evidenceMode === "spend-trend";
    const autoDetectLive = input.autoDetectLive === true;
    const allowExhaustedRecovery = input.allowExhaustedRecovery === true;
    const keepAutoAcrossRooms = input.keepAutoAcrossRooms === true;
    const followCampaigns = input.followCampaigns === true;
    const rounding = roundingFor(evidence, keepAutoAcrossRooms);
    let lastBoundRoomStartedAt: string | undefined;
    const wait = input.expectedLiveSessionId === null && evidence === LIVE_ROOM_SPEND_TREND && canWaitForLive();
    if (!allowedEvidence(evidence) || !supportsContinuousEvidence(clientId, evidence) || !WEB_BUDGET_CAMPAIGN_ID.test(input.expectedCampaignId) ||
      (input.autoDetectLive !== undefined && (!autoDetectLive || evidence !== LIVE_ROOM_SPEND_TREND || !canAutoDetect())) ||
      (input.allowExhaustedRecovery !== undefined && (!allowExhaustedRecovery || !autoDetectLive)) ||
      (input.keepAutoAcrossRooms !== undefined && (!keepAutoAcrossRooms || !autoDetectLive)) ||
      (input.followCampaigns !== undefined && (!followCampaigns || !keepAutoAcrossRooms || !autoDetectLive || !canFollowCampaigns())) ||
      input.evidenceMode !== (evidence === "verified-room" ? undefined : evidence) ||
      (trend ? input.expectedLiveSessionId !== undefined || input.nativeAutoOff !== undefined || input.noConcurrentChanges !== undefined
        : (!wait && (typeof input.expectedLiveSessionId !== "string" || !WEB_BUDGET_CAMPAIGN_ID.test(input.expectedLiveSessionId))) ||
          input.nativeAutoOff !== true || input.noConcurrentChanges !== true) || await legacyBusy()) throw unavailable();
    const campaignId = await discover();
    if (!campaignId || campaignId !== input.expectedCampaignId) throw unavailable();
    const ready = autoDetectLive ? await readDetected(campaignId, input.expectedLiveSessionId ?? undefined).then(({ context, policy, fenced }) => {
      const at = now();
      if (!context || !validScheduledContext(context, campaignId, at) || scheduledBlockers(context, policy, fenced, at, rounding).length ||
        (keepAutoAcrossRooms && persistentSettingsHold(context))) return null;
      if (!wait) {
        if (!verifiedDetectedRoom(context, at) || context.liveSessionId !== input.expectedLiveSessionId) return null;
        lastBoundRoomStartedAt = context.liveSessionStartedAt;
      }
      return { context, policy };
    }) : wait ? await readScheduled(campaignId).then(({ context, policy, fenced }) => {
      const at = now();
      return context && validScheduledContext(context, campaignId, at) && !scheduledBlockers(context, policy, fenced, at, rounding).length ? { context, policy } : null;
    }) : await read(campaignId, evidence).then(({ context, policy, fenced }) =>
      (trend || hasRoom(context) && context.liveSessionId === input.expectedLiveSessionId) && canStart(context, policy, fenced, now(), evidence, rounding)
        ? { context, policy } : null);
    if (!ready || ready.context.campaignId !== campaignId || ready.context.budgetMinor !== input.expectedBudgetMinor ||
      ready.policy.revision !== input.expectedPolicyRevision || (followCampaigns && policyPinsCampaign(ready.policy)) ||
      !await recheckOperator() || !allowedEvidence(evidence) || (followCampaigns && !canFollowCampaigns())) throw unavailable();
    const { context, policy } = ready;
    const row = await sessions.arm({ sessionId: randomUUID(), ownerId, campaignId,
      policyRevision: policy.revision, baselineBudgetMinor: context.budgetMinor, baselineFingerprint: context.fingerprint,
      ...(trend ? { evidenceMode: "spend-trend" as const, liveSessionId: null, nativeAutoOffAttested: false as const, noConcurrentChangesAttested: false as const }
        : { ...(evidence === LIVE_ROOM_SPEND_TREND ? { evidenceMode: evidence } : {}), liveSessionId: input.expectedLiveSessionId,
          nativeAutoOffAttested: true as const, noConcurrentChangesAttested: true as const,
          ...(autoDetectLive ? { autoDetectLive: true as const } : {}), ...(allowExhaustedRecovery ? { allowExhaustedRecovery: true as const } : {}),
          ...(followCampaigns ? { followCampaigns: true as const } : {}),
          ...(keepAutoAcrossRooms ? { keepAutoAcrossRooms: true as const, baselineSettingsFingerprint: context.settingsFingerprint,
            baselineNonRoiSettingsFingerprint: context.nonRoiSettingsFingerprint,
            ...(lastBoundRoomStartedAt ? { lastBoundRoomStartedAt } : {}) } : {}) }) });
    if (!row) throw new WebBudgetError("AUTO_BUDGET_SESSION_EXISTS", 409, "มีรอบ Auto หรือรายการที่ยังต้องตรวจสอบอยู่แล้ว");
    return { sessionId: row.sessionId, startedAt: row.authorizedAt, ...(wait ? { waitingForLive: true as const } : {}) };
  }
  async function enableCampaignFollow(ownerId: number, sessionId: string, recheckOperator: () => Promise<boolean>) {
    if (!WEB_BUDGET_OPERATION_ID.test(sessionId) || !canFollowCampaigns() || !await recheckOperator()) throw unavailable();
    const row = await sessions.getLatest();
    if (!row || row.sessionId !== sessionId || row.ownerId !== ownerId ||
      !await recheckOwner(ownerId, row.authorizedAt)) throw unavailable();
    if (row.followCampaigns === true && row.status === "ACTIVE" && row.operationId === null) return { following: true as const };
    if (!canEnableFollow(row) || await legacyBusy()) throw unavailable();
    const [policy, fenced] = await Promise.all([adapters.readPolicy(), ledger.hasFence(row.campaignId)]);
    if (policyPinsCampaign(policy)) throw new WebBudgetError("AUTO_CAMPAIGN_FOLLOW_POLICY_PINNED", 409,
      "Auto ยังผูกกับแคมเปญเดิมตามการกู้คืน จึงเปิดใช้ข้ามแคมเปญไม่ได้");
    if (policy.locked !== false || fenced !== false || policy.autoLineReady !== true ||
      !await recheckOperator() || !await recheckOwner(ownerId, row.authorizedAt) ||
      !canEnableFollow(row) || !freshPolicy(policy, now())) throw unavailable();
    const changed = await sessions.enableCampaignFollow(row);
    if (!changed || changed.followCampaigns !== true) throw unavailable();
    return { following: true as const };
  }
  async function stop(ownerId: number, sessionId: string) {
    return { stopped: !!await sessions.stop(ownerId, sessionId, "OPERATOR_STOPPED") };
  }

  async function reconcile(row: Session) {
    const id = row.operationId;
    if (!id) return;
    const op = await ledger.get(row.ownerId, id);
    if (!op || op.source !== "auto" || op.campaignId !== row.campaignId || op.fingerprint !== row.baselineFingerprint ||
      op.currentBudgetMinor !== row.baselineBudgetMinor || op.cap.revision !== row.policyRevision) {
      await sessions.markUnknown(row, id);
      return;
    }
    if (op.status === "APPLIED_VERIFIED" && op.observedBudgetMinor === op.targetBudgetMinor && op.observedFingerprint) {
      // Repeat only the idempotent LINE bridge handoff on a lost response, never the TikTok POST.
      if (op.leaseHandoff && op.leaseHandoff !== "ACKED") return;
      if (!op.leaseHandoff) await adapters.finishLease(id, "APPLIED_VERIFIED"); // unchanged legacy reconciliation
      await sessions.settleVerified(row, id, { budgetMinor: op.observedBudgetMinor, fingerprint: op.observedFingerprint });
    } else if (op.status === "NOT_SENT" ||
      (op.status === "PREPARED" && instant(op.expiresAt) <= now().getTime())) {
      // A pre-lease failure has no handoff. A newly durable cancellation must be acknowledged first.
      if (op.leaseHandoff && op.leaseHandoff !== "ACKED") return;
      await sessions.settleNotSent(row, id);
    } else if (op.status === "OUTCOME_UNKNOWN" || op.status === "APPLIED_VERIFIED" || op.status === "PROVIDER_REJECTED" ||
      (op.status === "PROCESSING" && instant(op.expiresAt) + 30_000 <= now().getTime())) {
      await sessions.markUnknown(row, id);
    }
  }

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    const tickStartedAt = now().toISOString();
    let reason: PpanAutoTickReason = "ERROR", sessionId: string | null = null, lastValidReadAt: string | null = null;
    let publicDetail: string | undefined, followCandidate: string | undefined;
    let checkHealth: CreatorAutoCheckObservation | undefined;
    try {
      const row = await sessions.getLatest();
      if (!row) { pulse = undefined; reason = "NOT_ARMED"; return; }
      sessionId = row.sessionId;
      const evidence = row.evidenceMode ?? "verified-room", trend = evidence === "spend-trend";
      const roomTrend = evidence === LIVE_ROOM_SPEND_TREND, needsPair = trend || roomTrend;
      const persistent = row.keepAutoAcrossRooms === true;
      const rounding = roundingFor(evidence, persistent);
      if (row.status === "ACTIVE" && !allowedEvidence(evidence)) {
        reason = "AUTO_DISABLED";
        if (!persistent) await sessions.stop(row.ownerId, row.sessionId, "AUTO_DISABLED");
      }
      if (row.operationId) { pulse = undefined; await reconcile(row); reason = row.lastOutcome === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN" : "PENDING"; return; }
      if (row.status !== "ACTIVE" || !allowedEvidence(evidence)) { pulse = undefined; if (reason !== "AUTO_DISABLED") reason = "SESSION_STOPPED"; return; }
      if (!await recheckOwner(row.ownerId, row.authorizedAt)) { await sessions.stop(row.ownerId, row.sessionId, "AUTHORITY_REVOKED"); reason = "AUTHORITY_REVOKED"; return; }
      if (await legacyBusy()) { if (roomTrend) pulse = undefined; reason = "LEGACY_BUSY"; return; }
      if (persistent && observeCheckHealth) checkHealth = { sessionId: row.sessionId, ownerId: row.ownerId,
        authorizedAt: row.authorizedAt, checkedAt: tickStartedAt, outcome: "CHECK_FAILED" };
      reason = "CONTEXT_UNAVAILABLE";
      let campaign: string | null;
      try { campaign = await discover(); }
      catch (error) {
        if (canUseCampaignFollow(row) && campaignSelectionAmbiguous(error)) {
          pulse = undefined;
          reason = "CAMPAIGN_ENDED";
          publicDetail = "CAMPAIGN_FOLLOW_AMBIGUOUS";
          if (checkHealth) checkHealth.outcome = "NORMAL_HOLD";
          return;
        }
        throw error;
      }
      if (campaign !== row.campaignId) {
        pulse = undefined; reason = "CAMPAIGN_ENDED";
        if (canUseCampaignFollow(row) && campaign && WEB_BUDGET_CAMPAIGN_ID.test(campaign)) {
          followCandidate = campaign;
          const followed = await followVerifiedCampaign(row, campaign);
          reason = followed.reason;
          publicDetail = followed.detail;
          lastValidReadAt = followed.readAt;
          if (checkHealth) checkHealth.outcome = followed.outcome;
          return;
        }
        if (checkHealth) checkHealth.outcome = "NORMAL_HOLD"; // a successful list read, not a provider error
        if (persistent) publicDetail = campaign && WEB_BUDGET_CAMPAIGN_ID.test(campaign) ? "CAMPAIGN_CHANGED" : "CAMPAIGN_NOT_VISIBLE";
        else await sessions.stop(row.ownerId, row.sessionId, "CAMPAIGN_ENDED");
        return;
      }
      // Legacy auto-detect binds only one room. Only the separate persistent
      // opt-in can move to a replacement room for the same campaign.
      const autoDetect = row.autoDetectLive === true;
      if (autoDetect && !canAutoDetect()) { pulse = undefined; checkHealth = undefined; return; }
      const tracking = persistent ? await trackPersistent(row, campaign) : null;
      if (checkHealth && tracking) checkHealth.outcome = tracking.readOutcome;
      if (tracking && !tracking.full) {
        pulse = undefined;
        if (tracking.firstSample) observeTrend(tracking.firstSample.row, tracking.firstSample.context);
        reason = tracking.reason; publicDetail = tracking.detail; return;
      }
      const detectedFull = tracking?.full ?? (autoDetect && !waiting(row)
        ? await read(campaign, evidence, row.liveSessionId ?? undefined, true).catch(() => null) : null);
      if (autoDetect && (waiting(row) || !detectedFull)) {
        pulse = undefined;
        const { context, policy, fenced } = await readDetected(campaign, row.liveSessionId ?? undefined), at = now();
        if (!context) { await sessions.stop(row.ownerId, row.sessionId, "CAMPAIGN_ENDED"); reason = "CAMPAIGN_ENDED"; return; }
        if (!validScheduledContext(context, campaign, at)) return;
        if (policy.revision !== row.policyRevision) { await sessions.stop(row.ownerId, row.sessionId, "CAP_CHANGED"); reason = "CAP_CHANGED"; return; }
        if (context.budgetMinor !== row.baselineBudgetMinor || context.fingerprint !== row.baselineFingerprint) {
          await sessions.stop(row.ownerId, row.sessionId, "BASELINE_CHANGED"); reason = "BASELINE_CHANGED"; return;
        }
        const active = verifiedDetectedRoom(context, at);
        if (row.liveSessionId !== null) {
          if (verifiedEnded(context) || (active && context.liveSessionId !== row.liveSessionId)) {
            await sessions.stop(row.ownerId, row.sessionId, "LIVE_ENDED"); reason = "LIVE_ENDED";
          } else reason = active ? "SPEND_UPDATE_PENDING" : "LIVE_DELIVERY_UNVERIFIED";
          return;
        }
        if (!active) { reason = "LIVE_DELIVERY_UNVERIFIED"; return; }
        const reasons = scheduledBlockers(context, policy, fenced, at, rounding);
        if (reasons.length) { reason = reasons.includes("NATIVE_AUTO_CONFLICT") ? "NATIVE_AUTO_CONFLICT" :
          reasons.includes("WRITE_LOCKED") ? "WRITE_LOCKED" : reasons.includes("LINE_NOT_READY") ? "LINE_NOT_READY" : "CONTEXT_UNAVAILABLE"; return; }
        const bound = await sessions.bindLiveSession(row, context.liveSessionId);
        reason = bound ? "SPEND_UPDATE_PENDING" : "WRITE_LOCKED";
        return; // Binding is not a spend sample or a write.
      }
      if (waiting(row)) {
        pulse = undefined;
        const full = await read(campaign, evidence).catch(() => null);
        if (!full) {
          const { context, policy } = await readScheduled(campaign);
          if (!context) { await sessions.stop(row.ownerId, row.sessionId, "CAMPAIGN_ENDED"); reason = "CAMPAIGN_ENDED"; return; }
          if (!validScheduledContext(context, campaign, now())) return;
          if (policy.revision !== row.policyRevision) { await sessions.stop(row.ownerId, row.sessionId, "CAP_CHANGED"); reason = "CAP_CHANGED"; return; }
          if (context.budgetMinor !== row.baselineBudgetMinor || context.fingerprint !== row.baselineFingerprint) {
            await sessions.stop(row.ownerId, row.sessionId, "BASELINE_CHANGED"); reason = "BASELINE_CHANGED"; return;
          }
          reason = "LIVE_DELIVERY_UNVERIFIED";
          return; // No report, no write and no use of a fabricated zero.
        }
        const { context, policy, fenced } = full, at = now();
        if (context.campaignId !== campaign || !freshContext(context, at)) return;
        if (policy.revision !== row.policyRevision) { await sessions.stop(row.ownerId, row.sessionId, "CAP_CHANGED"); reason = "CAP_CHANGED"; return; }
        if (context.budgetMinor !== row.baselineBudgetMinor || context.fingerprint !== row.baselineFingerprint) {
          await sessions.stop(row.ownerId, row.sessionId, "BASELINE_CHANGED"); reason = "BASELINE_CHANGED"; return;
        }
        const blocked = blockers(context, policy, fenced, at, evidence)[0];
        if (blocked) { reason = blocked; return; }
        // A stale ONGOING report for a room predating this authorization is
        // not evidence of the next LIVE. One minute covers pre-arm/start races.
        const launched = instant(context.liveSessionStartedAt);
        if (!hasRoom(context) || !(launched >= instant(row.authorizedAt) - 60_000 && launched <= at.getTime())) {
          reason = "LIVE_DELIVERY_UNVERIFIED"; return;
        }
        const bound = await sessions.bindLiveSession(row, context.liveSessionId);
        if (bound) observeTrend(bound, context);
        reason = bound ? "SPEND_TREND_PENDING" : "WRITE_LOCKED";
        return; // Never send on the first verified room/spend reading.
      }
      const { context, policy, fenced } = detectedFull ?? await read(campaign, evidence, row.liveSessionId ?? undefined), at = now();
      if (context.campaignId !== campaign || !freshContext(context, at)) { pulse = undefined; if (checkHealth) checkHealth.outcome = "CHECK_FAILED"; return; }
      const verdict = preview(context, policy, at, rounding);
      if (checkHealth && (verdict.status === "CONTEXT_UNVERIFIED" || verdict.status === "POLICY_UNAVAILABLE")) checkHealth.outcome = "CHECK_FAILED";
      if (verdict.status !== "CONTEXT_UNVERIFIED") lastValidReadAt = context.observedAt;
      reason = "ERROR";
      if (verifiedEnded(context) || (!trend && hasRoom(context) && context.liveSessionId !== row.liveSessionId)) {
        await sessions.stop(row.ownerId, row.sessionId, "LIVE_ENDED"); reason = "LIVE_ENDED"; return;
      }
      if (policy.revision !== row.policyRevision) { await sessions.stop(row.ownerId, row.sessionId, "CAP_CHANGED"); reason = "CAP_CHANGED"; return; }
      if (context.budgetMinor !== row.baselineBudgetMinor || context.fingerprint !== row.baselineFingerprint) {
        pulse = undefined;
        if (!trend) { await sessions.stop(row.ownerId, row.sessionId, "BASELINE_CHANGED"); reason = "BASELINE_CHANGED"; return; }
        if (!canStart(context, policy, fenced, at, evidence, rounding)) { reason = "BASELINE_CHANGED"; return; }
        const adopted = await sessions.adoptBaseline(row, { budgetMinor: context.budgetMinor, fingerprint: context.fingerprint, policyRevision: policy.revision });
        if (adopted) observeTrend(adopted, context);
        reason = adopted ? "BASELINE_ADOPTED" : "WRITE_LOCKED";
        return;
      }
      const current = row;
      if (autoDetect && !verifiedDetectedRoom(context, at)) { pulse = undefined; reason = "LIVE_DELIVERY_UNVERIFIED"; return; }
      const blocked = blockers(context, policy, fenced, at, evidence, current)[0];
      if (blocked) { pulse = undefined; reason = blocked; return; }
      const previousSpend = needsPair ? observeTrend(current, context) : null;
      if (verdict.status !== "WOULD_INCREASE") {
        reason = verdict.status === "BELOW_THRESHOLD" ? "BELOW_THRESHOLD" : verdict.status === "CAMPAIGN_CAP_EXCEEDED" || verdict.status === "CLIENT_DAILY_CAP_EXCEEDED" ? "CAP_REACHED" : "TARGET_UNAVAILABLE";
        return;
      }
      if (needsPair && previousSpend === null) { reason = "SPEND_TREND_PENDING"; return; }
      if (!allowedEvidence(evidence)) { reason = "AUTO_DISABLED"; return; }
      const dayEnd = Date.parse(`${context.reportingDate}T00:00:00+07:00`) + 86_400_000;
      if (roomTrend && dayEnd - now().getTime() < 30_000) {
        pulse = undefined; reason = "SPEND_UPDATE_PENDING"; return;
      }
      const op = await writer.prepare(row.ownerId, { expectedCampaignId: row.campaignId,
        expectedBudgetMinor: row.baselineBudgetMinor, targetBudgetMinor: verdict.targetBudgetMinor }, "auto");
      // Preparing a proposal near midnight can finish after the reporting day
      // changed. Wait for a fresh pair instead of consuming an Auto attempt.
      if (roomTrend && (bangkokDay(now()) !== context.reportingDate || instant(op.expiresAt) - now().getTime() < 15_000)) {
        pulse = undefined; reason = "SPEND_UPDATE_PENDING"; return;
      }
      const reserved = rounding === "ceil-baht" ? await sessions.reserve(row, op.operationId, verdict.targetBudgetMinor, rounding)
        : await sessions.reserve(row, op.operationId, verdict.targetBudgetMinor);
      if (!reserved) { reason = "WRITE_LOCKED"; return; }
      if (needsPair) pulse = undefined; // A second increase always needs a new pair.
      const allowed = async () => allowedEvidence(evidence) && await recheckOwner(current.ownerId, current.authorizedAt) && await sessions.isReserved(current, op.operationId);
      const result = await writer.confirm(row.ownerId, { operationId: op.operationId,
        ...(trend ? { evidenceMode: "spend-trend" as const } : { ...(roomTrend ? { evidenceMode: LIVE_ROOM_SPEND_TREND } : {}),
          ...(autoDetect ? { autoDetectLive: true as const } : {}), nativeAutoOff: true as const, noConcurrentChanges: true as const }) }, allowed,
        async (latest, latestPolicy) => {
          const nowAt = now(), decision = preview(latest, latestPolicy, nowAt, rounding);
          const sameRoom = hasRoom(latest) && latest.liveSessionId === current.liveSessionId;
          const sameSampleScope = previousSpend !== null && latest.reportingDate === context.reportingDate &&
            instant(latest.observedAt) >= instant(context.observedAt) && (!autoDetect || (verifiedDetectedRoom(latest, nowAt) &&
              latest.liveSessionStartedAt === context.liveSessionStartedAt && (latest.roomSpendMinor ?? -1) >= (context.roomSpendMinor ?? Infinity)));
          const qualified = sameSampleScope && (previousSpend.kind === "exhausted"
            ? current.allowExhaustedRecovery === true && autoDetect && confirmedExhaustion(latest, current.lastVerifiedAt !== null) && latest.spendMinor >= context.spendMinor
            : latest.spendMinor > previousSpend.spend && (!autoDetect || (latest.roomSpendMinor ?? -1) > (previousSpend.roomSpend ?? Infinity)));
          const signal = trend ? qualified : sameRoom && (!roomTrend || (qualified && latest.spendMinor >= context.spendMinor));
          const same = latest.campaignId === current.campaignId && latest.budgetMinor === current.baselineBudgetMinor &&
            latest.fingerprint === current.baselineFingerprint && latestPolicy.revision === current.policyRevision &&
            (!persistent || (latest.settingsFingerprint === current.baselineSettingsFingerprint &&
              latest.nonRoiSettingsFingerprint === current.baselineNonRoiSettingsFingerprint));
          const eligible = decision.status === "WOULD_INCREASE" && decision.targetBudgetMinor === verdict.targetBudgetMinor &&
            !blockers(latest, latestPolicy, false, nowAt, evidence, current).length;
          if (trend && (!signal || !same || !eligible)) throw new WebBudgetError(!signal ? "PPAN_TREND_PREFLIGHT_SIGNAL" :
            !same ? "PPAN_TREND_PREFLIGHT_BASELINE" : "PPAN_TREND_PREFLIGHT_POLICY", 409, "ข้อมูลเปลี่ยนระหว่างตรวจซ้ำ");
          if (!signal || !same || !eligible) return false;
          const authorized = await allowed();
          if (trend && !authorized) throw new WebBudgetError("PPAN_TREND_PREFLIGHT_AUTHORITY", 409, "ยืนยันสิทธิ์ปรับงบไม่สำเร็จ");
          return authorized;
        }, rounding);
      await reconcile({ ...row, operationId: op.operationId });
      reason = result.status === "APPLIED_VERIFIED" || result.status === "NOT_SENT" || result.status === "OUTCOME_UNKNOWN" ? result.status : "PENDING";
    } catch (error) { pulse = undefined; throw error; } finally {
      busy = false;
      const display = publicDetail ?? (["AUTO_DISABLED", "CONTEXT_UNAVAILABLE", "NATIVE_AUTO_CONFLICT", "LINE_NOT_READY", "WRITE_LOCKED",
        "LIVE_DELIVERY_UNVERIFIED", "SPEND_UPDATE_PENDING", "SPEND_TREND_PENDING", "BELOW_THRESHOLD", "CAP_REACHED", "TARGET_UNAVAILABLE",
        "LEGACY_BUSY"].includes(reason) ? reason : undefined);
      lastTick = sessionId && display ? { sessionId, at: now().getTime(), reason: display, candidate: followCandidate } : undefined;
      await Promise.all([
        observeTick?.({ checkedAt: now().toISOString(), reason, sessionId, lastValidReadAt }).catch(() => undefined),
        checkHealth && observeCheckHealth?.(checkHealth).catch(() => undefined),
      ]);
    }
  }
  return { status, arm, enableCampaignFollow, stop, tick };
}
