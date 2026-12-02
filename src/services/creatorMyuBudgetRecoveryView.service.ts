import { createHash } from "node:crypto";
import { CREATOR_BUDGET_MYU_RECOVERY_CLIENT as CLIENT, CREATOR_BUDGET_MYU_RECOVERY_OLD_CAMPAIGN as OLD_CAMPAIGN,
  CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION as OLD_OPERATION, validCreatorBudgetRecoveryEvidence,
  validCreatorBudgetRecoveryRequest, type CreatorBudgetRecoveryEvidence, type CreatorBudgetRecoveryRecord,
  type CreatorBudgetRecoveryRequest } from "./creatorBudgetRecovery.store";

const ID = /^[1-9]\d{5,30}$/;
type Tuple = Omit<CreatorBudgetRecoveryRequest, "acknowledgedUnknown">;
export type MyuBudgetRecoveryView = { clientId: typeof CLIENT; state: "UNAVAILABLE" }
  | ({ clientId: typeof CLIENT; state: "AVAILABLE" | "STAGED" | "QUARANTINED" } & Tuple);

function tupleFor(newCampaignId: string): Tuple {
  // This ID deduplicates the exact review across refreshes; it is not authority.
  const id = createHash("sha256").update(JSON.stringify(["myu-unknown-recovery-v1", OLD_OPERATION, newCampaignId])).digest().subarray(0, 16);
  id[6] = (id[6] & 0x0f) | 0x40;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = id.toString("hex");
  return { recoveryId: `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`,
    oldOperationId: OLD_OPERATION, oldCampaignId: OLD_CAMPAIGN, newCampaignId };
}
export function validMyuRecoveryReview(input: CreatorBudgetRecoveryRequest): boolean {
  return validCreatorBudgetRecoveryRequest(input, CLIENT) && input.recoveryId === tupleFor(input.newCampaignId).recoveryId;
}

export function createMyuBudgetRecoveryView({ enabled, discover, isExactStoppedUnknown, existing, readEvidence, now = () => new Date() }: {
  enabled(): boolean;
  discover(): Promise<string | null>;
  isExactStoppedUnknown(ownerId: number): Promise<boolean>;
  existing(): Promise<CreatorBudgetRecoveryRecord | null>;
  readEvidence(oldCampaignId: string, newCampaignId: string): Promise<CreatorBudgetRecoveryEvidence>;
  now?: () => Date;
}) {
  const unavailable = { clientId: CLIENT, state: "UNAVAILABLE" } as const;
  return async (ownerId: number): Promise<MyuBudgetRecoveryView> => {
    if (!enabled() || !Number.isSafeInteger(ownerId) || ownerId <= 0) return unavailable;
    try {
      const saved = await existing();
      if (saved) {
        if (saved.operatorUserId !== ownerId || saved.clientId !== CLIENT || !validMyuRecoveryReview(saved)) return unavailable;
        return { clientId: CLIENT, state: saved.status, ...tupleFor(saved.newCampaignId) };
      }
      if (!await isExactStoppedUnknown(ownerId)) return unavailable;
      const current = await discover();
      if (current === null || !ID.test(current) || current === OLD_CAMPAIGN) return unavailable;
      const tuple = tupleFor(current);
      if (!validCreatorBudgetRecoveryEvidence(await readEvidence(OLD_CAMPAIGN, current),
        { ...tuple, acknowledgedUnknown: true }, now(), CLIENT) || !enabled()) return unavailable;
      return { clientId: CLIENT, state: "AVAILABLE", ...tuple };
    } catch { return unavailable; }
  };
}
