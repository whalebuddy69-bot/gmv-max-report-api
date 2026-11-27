import { randomUUID } from "node:crypto";
import { isContinuousCreatorBudgetScope, type CreatorBudgetScope } from "./creatorBudgetScope";
import type { CreatorWebBudgetDatabase } from "./creatorWebBudget.store";
import type { WebBudgetOutcome } from "./creatorWebBudget.service";

export const CREATOR_BUDGET_HANDOFF_TABLE = "creator_budget_terminal_handoffs";
export type CreatorBudgetHandoffPhase = "INTENT" | "PENDING" | "ACKED";
export const CREATOR_BUDGET_HANDOFF_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS ${CREATOR_BUDGET_HANDOFF_TABLE} (
  client_id text NOT NULL CHECK (client_id IN ('punpan_020','srihiw','nnshop5719','ashopbytheta','myushop4','bubpa_shop189','koolkool888','boomkan','luckyandrich59')),
  operation_id uuid NOT NULL,
  owner_id bigint NOT NULL CHECK (owner_id > 0),
  policy_revision bigint NOT NULL CHECK (policy_revision > 0),
  cancellation_campaign_id text CHECK (cancellation_campaign_id IS NULL OR (client_id='bubpa_shop189' AND cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$')),
  phase text NOT NULL DEFAULT 'INTENT' CHECK (phase IN ('INTENT','PENDING','ACKED')),
  outcome text CHECK (outcome IN ('NOT_SENT','PROVIDER_REJECTED','APPLIED_VERIFIED','OUTCOME_UNKNOWN')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1000000),
  last_failure_code text CHECK (last_failure_code IN ('CONTROL_HANDOFF_UNAVAILABLE','CONTROL_HANDOFF_UNCONFIGURED')),
  claim_id uuid,
  claimed_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz,
  PRIMARY KEY (client_id, operation_id),
  CHECK ((phase='INTENT' AND outcome IS NULL) OR (phase IN ('PENDING','ACKED') AND outcome IS NOT NULL)),
  CHECK ((claim_id IS NULL) = (claimed_until IS NULL)),
  CHECK ((phase='ACKED') = (acknowledged_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS creator_budget_terminal_handoffs_pending
  ON ${CREATOR_BUDGET_HANDOFF_TABLE}(client_id,next_attempt_at) WHERE phase='PENDING';
`;

export interface CreatorBudgetHandoff {
  clientId: CreatorBudgetScope; operationId: string; ownerId: number; revision: number;
  campaignId?: string; outcome: WebBudgetOutcome; claimId: string; attempts: number;
}
export type CreatorBudgetHandoffFailure = "CONTROL_HANDOFF_UNAVAILABLE" | "CONTROL_HANDOFF_UNCONFIGURED";
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("HANDOFF_STORE_UNAVAILABLE");
  return Array.isArray(value[0]) && typeof value[1] === "number" ? value[0] : value;
}
export function createCreatorBudgetHandoffStore(database: CreatorWebBudgetDatabase) {
  async function run<T>(work: (query: (sql: string, parameters?: unknown[]) => Promise<unknown>) => Promise<T>): Promise<T> {
    const runner = database.createQueryRunner(); let begun = false;
    try {
      await runner.connect(); await runner.query("BEGIN"); begun = true;
      await runner.query("SET LOCAL lock_timeout = '3s'");
      await runner.query("SET LOCAL statement_timeout = '5s'");
      await runner.query("SET LOCAL synchronous_commit = 'on'");
      const value = await work((sql, args) => runner.query(sql, args));
      await runner.query("COMMIT"); begun = false; return value;
    } catch {
      if (begun) try { await runner.query("ROLLBACK"); } catch { /* Ambiguous ACK safely repeats the same handoff. */ }
      throw new Error("HANDOFF_STORE_UNAVAILABLE");
    } finally { try { await runner.release(); } catch { /* No driver details leave this boundary. */ } }
  }
  return {
    async ensureSchema() { await run(async query => { await query(CREATOR_BUDGET_HANDOFF_SCHEMA_SQL); }); },
    async claim(clientId: CreatorBudgetScope, operationId?: string): Promise<CreatorBudgetHandoff | null> {
      if (!isContinuousCreatorBudgetScope(clientId)) throw new Error("HANDOFF_SCOPE_UNCONFIGURED");
      return run(async query => {
        const claimId = randomUUID();
        const found = rows(await query(`UPDATE ${CREATOR_BUDGET_HANDOFF_TABLE} h
          SET claim_id=$3, claimed_until=clock_timestamp()+interval '30 seconds',
            attempts=LEAST(attempts+1,1000000), updated_at=clock_timestamp()
          WHERE (h.client_id,h.operation_id) IN (
            SELECT client_id,operation_id FROM ${CREATOR_BUDGET_HANDOFF_TABLE}
            WHERE client_id=$1 AND phase='PENDING' AND next_attempt_at<=clock_timestamp()
              AND (claimed_until IS NULL OR claimed_until<=clock_timestamp())
              AND ($2::uuid IS NULL OR operation_id=$2::uuid)
            ORDER BY next_attempt_at,created_at,operation_id LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`, [clientId, operationId ?? null, claimId]));
        if (!found.length) return null;
        const row = found[0], ownerId = Number(row.owner_id), revision = Number(row.policy_revision), attempts = Number(row.attempts);
        if (found.length !== 1 || row.client_id !== clientId || !Number.isSafeInteger(ownerId) || ownerId <= 0 ||
          !Number.isSafeInteger(revision) || revision <= 0 || !Number.isSafeInteger(attempts) || attempts < 1 ||
          !["NOT_SENT","PROVIDER_REJECTED","APPLIED_VERIFIED","OUTCOME_UNKNOWN"].includes(String(row.outcome)) ||
          typeof row.operation_id !== "string" || row.claim_id !== claimId ||
          (row.cancellation_campaign_id != null && (clientId !== "bubpa_shop189" || typeof row.cancellation_campaign_id !== "string"))) {
          throw new Error("HANDOFF_STORE_UNAVAILABLE");
        }
        return { clientId, operationId: row.operation_id, ownerId, revision, outcome: row.outcome as WebBudgetOutcome,
          claimId, attempts, ...(typeof row.cancellation_campaign_id === "string" ? { campaignId: row.cancellation_campaign_id } : {}) };
      });
    },
    async acknowledge(item: CreatorBudgetHandoff): Promise<void> {
      await run(async query => { await query(`UPDATE ${CREATOR_BUDGET_HANDOFF_TABLE}
        SET phase='ACKED', acknowledged_at=clock_timestamp(), last_failure_code=NULL,
          claim_id=NULL,claimed_until=NULL,updated_at=clock_timestamp()
        WHERE client_id=$1 AND operation_id=$2 AND phase='PENDING' AND claim_id=$3 AND outcome=$4`,
      [item.clientId,item.operationId,item.claimId,item.outcome]); });
    },
    async retry(item: CreatorBudgetHandoff, code: CreatorBudgetHandoffFailure): Promise<void> {
      // Bounded, code-only diagnostics: never store provider bodies, URLs or credentials.
      const safeCode = code === "CONTROL_HANDOFF_UNCONFIGURED" ? code : "CONTROL_HANDOFF_UNAVAILABLE";
      await run(async query => { await query(`UPDATE ${CREATOR_BUDGET_HANDOFF_TABLE}
        SET last_failure_code=$4,claim_id=NULL,claimed_until=NULL,
          next_attempt_at=clock_timestamp()+interval '15 seconds',updated_at=clock_timestamp()
        WHERE client_id=$1 AND operation_id=$2 AND phase='PENDING' AND claim_id=$3`,
      [item.clientId,item.operationId,item.claimId,safeCode]); });
    },
  };
}
