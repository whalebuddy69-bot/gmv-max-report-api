import { randomUUID } from "node:crypto";
import { isContinuousCreatorBudgetScope, type CreatorBudgetScope } from "./creatorBudgetScope";
import type { CreatorWebBudgetDatabase } from "./creatorWebBudget.store";
import type { WebBudgetOutcome } from "./creatorWebBudget.service";

export const CREATOR_BUDGET_HANDOFF_TABLE = "creator_budget_terminal_handoffs";
export const CREATOR_BUDGET_MYU_HANDOFF_CAMPAIGNS = "creator_budget_myu_handoff_campaigns";
export type CreatorBudgetHandoffPhase = "INTENT" | "PENDING" | "ACKED";
const PUBLISHED_SCOPES = ["punpan_020","srihiw","nnshop5719","ashopbytheta","myushop4","bubpa_shop189","koolkool888","boomkan","luckyandrich59"];
const HANDOFF_SCOPES = [...PUBLISHED_SCOPES,"allmars77"];
const SCOPE_CHECK = HANDOFF_SCOPES.map(value=>`'${value}'`).join(",");
const scopeExpression = (values: string[]) => `(client_id = ANY (ARRAY[${values.map(value=>`'${value}'::text`).join(", ")}]))`;
const SCOPE_NAME = "creator_budget_terminal_handoffs_scope_v2";
// The original table has a second client-ID CHECK protecting recovered Bubpa cancellations.
// Widen only the exact published scope guard, preserving that cross-column safety guard.
const SCOPE_UPGRADE = `
DO $creator_budget_handoff_scopes$
DECLARE
  relation regclass := '${CREATOR_BUDGET_HANDOFF_TABLE}'::regclass;
  scope_checks name[];
  observed_expression text;
  observed_valid boolean;
  cancellation_expression text;
  cancellation_valid boolean;
  hidden_version_present boolean;
  already_current boolean;
BEGIN
  FOR pass IN 1..2 LOOP
    SELECT array_agg(c.conname ORDER BY c.conname) INTO scope_checks
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
      WHERE c.conrelid=relation AND c.contype='c' AND a.attname='client_id' AND NOT a.attisdropped
        AND c.conname<>'creator_budget_terminal_handoffs_check';
    SELECT pg_get_expr(conbin,conrelid),convalidated INTO observed_expression,observed_valid
      FROM pg_constraint WHERE conrelid=relation AND contype='c' AND conname=scope_checks[1];
    SELECT pg_get_expr(conbin,conrelid),convalidated INTO cancellation_expression,cancellation_valid
      FROM pg_constraint WHERE conrelid=relation AND contype='c'
        AND conname='creator_budget_terminal_handoffs_check';
    SELECT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=relation
      AND conname::text IN ('creator_budget_terminal_handoffs_client_id_check','${SCOPE_NAME}')
      AND conname<>scope_checks[1]) INTO hidden_version_present;
    already_current := cardinality(scope_checks)=1 AND scope_checks[1]::text='${SCOPE_NAME}' AND observed_valid
      AND NOT hidden_version_present AND observed_expression=$current$${scopeExpression(HANDOFF_SCOPES)}$current$
      AND cancellation_valid AND cancellation_expression=$cancellation$((cancellation_campaign_id IS NULL) OR ((client_id = 'bubpa_shop189'::text) AND (cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$'::text)))$cancellation$;
    IF already_current THEN EXIT; END IF;
    IF pass=1 THEN LOCK TABLE ${CREATOR_BUDGET_HANDOFF_TABLE} IN ACCESS EXCLUSIVE MODE; END IF;
  END LOOP;
  IF already_current THEN RETURN; END IF;
  IF cardinality(scope_checks) IS DISTINCT FROM 1 OR observed_valid IS DISTINCT FROM true OR hidden_version_present
    OR scope_checks[1]::text IS DISTINCT FROM 'creator_budget_terminal_handoffs_client_id_check'
    OR observed_expression IS DISTINCT FROM $published$${scopeExpression(PUBLISHED_SCOPES)}$published$
    OR cancellation_valid IS DISTINCT FROM true
    OR cancellation_expression IS DISTINCT FROM $cancellation$((cancellation_campaign_id IS NULL) OR ((client_id = 'bubpa_shop189'::text) AND (cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$'::text)))$cancellation$ THEN
    RAISE EXCEPTION 'Unrecognized Creator budget handoff scope constraints';
  END IF;
  ALTER TABLE ${CREATOR_BUDGET_HANDOFF_TABLE} ADD CONSTRAINT ${SCOPE_NAME} CHECK (client_id IN (${SCOPE_CHECK}));
  ALTER TABLE ${CREATOR_BUDGET_HANDOFF_TABLE} DROP CONSTRAINT creator_budget_terminal_handoffs_client_id_check;
END
$creator_budget_handoff_scopes$;
`;
export const CREATOR_BUDGET_HANDOFF_SCHEMA_SQL = `
SELECT pg_advisory_xact_lock(821903782, 2);
CREATE TABLE IF NOT EXISTS ${CREATOR_BUDGET_HANDOFF_TABLE} (
  client_id text NOT NULL CONSTRAINT ${SCOPE_NAME} CHECK (client_id IN (${SCOPE_CHECK})),
  operation_id uuid NOT NULL,
  owner_id bigint NOT NULL CHECK (owner_id > 0),
  policy_revision bigint NOT NULL CHECK (policy_revision > 0),
  cancellation_campaign_id text CONSTRAINT creator_budget_terminal_handoffs_check CHECK (cancellation_campaign_id IS NULL OR (client_id='bubpa_shop189' AND cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$')),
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
${SCOPE_UPGRADE}
-- Separate exact-scoped metadata avoids breaking the old runner's published
-- handoff constraint checks during rollback. No existing handoff is changed.
CREATE TABLE IF NOT EXISTS ${CREATOR_BUDGET_MYU_HANDOFF_CAMPAIGNS} (
  client_id text NOT NULL CHECK(client_id='myushop4'),
  operation_id uuid NOT NULL,
  campaign_id text NOT NULL CHECK(campaign_id ~ '^[1-9][0-9]{5,30}$'),
  PRIMARY KEY(client_id,operation_id),
  FOREIGN KEY(client_id,operation_id) REFERENCES ${CREATOR_BUDGET_HANDOFF_TABLE}(client_id,operation_id)
);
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
const campaignIdRegex = /^[1-9]\d{5,30}$/;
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
          (row.cancellation_campaign_id != null && (clientId !== "bubpa_shop189" || typeof row.cancellation_campaign_id !== "string" ||
            !campaignIdRegex.test(row.cancellation_campaign_id)))) {
          throw new Error("HANDOFF_STORE_UNAVAILABLE");
        }
        let campaignId = row.cancellation_campaign_id;
        if (clientId === "myushop4") {
          const scoped = rows(await query(`SELECT campaign_id FROM ${CREATOR_BUDGET_MYU_HANDOFF_CAMPAIGNS}
            WHERE client_id=$1 AND operation_id=$2`, [clientId, row.operation_id]));
          const pinned = scoped[0]?.campaign_id;
          if (scoped.length > 1 || (scoped.length === 1 && (typeof pinned !== "string" || !campaignIdRegex.test(pinned)))) {
            throw new Error("HANDOFF_STORE_UNAVAILABLE");
          }
          campaignId = typeof pinned === "string" ? pinned : undefined;
        }
        return { clientId, operationId: row.operation_id, ownerId, revision, outcome: row.outcome as WebBudgetOutcome,
          claimId, attempts, ...(typeof campaignId === "string" ? { campaignId } : {}) };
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
