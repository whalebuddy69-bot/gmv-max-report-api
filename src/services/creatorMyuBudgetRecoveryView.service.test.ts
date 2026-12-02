import { describe, expect, it, vi } from "vitest";
import { createMyuBudgetRecoveryView, validMyuRecoveryReview } from "./creatorMyuBudgetRecoveryView.service";
import { CREATOR_BUDGET_MYU_RECOVERY_OLD_CAMPAIGN as OLD, CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION as OP,
  type CreatorBudgetRecoveryEvidence, type CreatorBudgetRecoveryRecord } from "./creatorBudgetRecovery.store";

const NEXT = "1883390606997521", NOW = "2026-12-02T00:52:10.000Z";
const proof: CreatorBudgetRecoveryEvidence = {
  clientId: "myushop4", advertiserId: "7658481851635613703", observedAt: NOW, identityFingerprint: "a".repeat(64),
  oldCampaignId: OLD, oldOperationStatus: "DISABLE", oldListOperationStatus: "DISABLE", oldBudgetMinor: 434100,
  newCampaignId: NEXT, newOperationStatus: "ENABLE", newListOperationStatus: "ENABLE", soleEnabledCampaignId: NEXT,
  newBudgetMinor: 30000, newFingerprint: "b".repeat(64), newSettingsFingerprint: "c".repeat(64),
  newNonRoiSettingsFingerprint: "d".repeat(64), newScheduleStartAt: "2026-12-01T16:46:46.000Z",
  newScheduleEndAt: "2036-11-28T16:46:46.000Z", nativeAutoState: "UNKNOWN",
};
function fixture() {
  const enabled=vi.fn(() => true), discover=vi.fn<() => Promise<string|null>>(async () => NEXT);
  const isExactStoppedUnknown=vi.fn(async (ownerId: number) => ownerId===27);
  const existing=vi.fn<() => Promise<CreatorBudgetRecoveryRecord|null>>(async () => null);
  const readEvidence=vi.fn(async () => proof);
  return { enabled, discover, isExactStoppedUnknown, existing, readEvidence,
    read:createMyuBudgetRecoveryView({ enabled, discover, isExactStoppedUnknown, existing, readEvidence, now:()=>new Date(NOW) }) };
}
describe("Myu exact read-only recovery review", () => {
  it("exposes a stable exact operator tuple only after checking both campaigns",async()=>{
    const f=fixture(), review=await f.read(27);
    expect(review).toMatchObject({ clientId:"myushop4",state:"AVAILABLE",oldOperationId:OP,oldCampaignId:OLD,newCampaignId:NEXT });
    expect(f.readEvidence).toHaveBeenCalledWith(OLD,NEXT);
    expect(await f.read(27)).toEqual(review);
    if(review.state==="UNAVAILABLE") throw new Error("Expected review");
    expect(validMyuRecoveryReview({ ...review, acknowledgedUnknown:true })).toBe(true);
    expect(validMyuRecoveryReview({ ...review, newCampaignId:"1880000000000000", acknowledgedUnknown:true })).toBe(false);
    f.existing.mockResolvedValue({ ...review, status:"STAGED", operatorUserId:27, acknowledgedUnknown:true } as CreatorBudgetRecoveryRecord);
    expect(await f.read(27)).toMatchObject({ state:"STAGED", recoveryId:review.recoveryId });
    expect(await f.read(42)).toEqual({ clientId:"myushop4",state:"UNAVAILABLE" });
  });
  it("never offers a review for disabled feature, a nonowner, enabled old, or stale proof",async()=>{
    const f=fixture();
    expect(await f.read(42)).toMatchObject({ state:"UNAVAILABLE" });
    expect(f.discover).not.toHaveBeenCalled();
    f.enabled.mockReturnValueOnce(false);
    expect(await f.read(27)).toMatchObject({ state:"UNAVAILABLE" });
    f.readEvidence.mockResolvedValueOnce({ ...proof,oldListOperationStatus:"ENABLE" } as unknown as CreatorBudgetRecoveryEvidence);
    expect(await f.read(27)).toMatchObject({ state:"UNAVAILABLE" });
    f.readEvidence.mockResolvedValueOnce({ ...proof,observedAt:"2026-12-02T00:51:00.000Z" });
    expect(await f.read(27)).toMatchObject({ state:"UNAVAILABLE" });
  });
});
