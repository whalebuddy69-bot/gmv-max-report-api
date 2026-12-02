import { createHash } from "node:crypto";
import type { CreatorWebBudgetDatabase } from "./creatorWebBudget.store";
import { CREATOR_BUDGET_HANDOFF_TABLE } from "./creatorBudgetHandoff.store";

// Intentionally only reviewed scopes. This is quarantine of a historical unknown,
// not a retry, a successful readback, or a general-purpose fence reset.
export const CREATOR_BUDGET_RECOVERY_CLIENT = "bubpa_shop189" as const;
export const CREATOR_BUDGET_RECOVERY_ADVERTISER = "7632368323640115207";
export const CREATOR_BUDGET_RECOVERY_TABLE = "creator_budget_unknown_recoveries";
export const CREATOR_BUDGET_MYU_RECOVERY_CLIENT = "myushop4" as const;
export const CREATOR_BUDGET_MYU_RECOVERY_ADVERTISER = "7658481851635613703";
export const CREATOR_BUDGET_MYU_RECOVERY_TABLE = "creator_budget_myu_unknown_recoveries";
export const CREATOR_BUDGET_MYU_RECOVERY_OLD_CAMPAIGN = "1882800587652257";
export const CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION = "8841611d-cd8c-4169-9015-20585c32c027";
export type CreatorBudgetRecoveryClient = typeof CREATOR_BUDGET_RECOVERY_CLIENT | typeof CREATOR_BUDGET_MYU_RECOVERY_CLIENT;
export function isCreatorBudgetRecoveryClient(value: unknown): value is CreatorBudgetRecoveryClient {
  return value === CREATOR_BUDGET_RECOVERY_CLIENT || value === CREATOR_BUDGET_MYU_RECOVERY_CLIENT;
}
// All SQL names are code-owned literals; no request data becomes a SQL identifier.
const SCOPES = {
  [CREATOR_BUDGET_RECOVERY_CLIENT]: { advertiser: CREATOR_BUDGET_RECOVERY_ADVERTISER, table: CREATOR_BUDGET_RECOVERY_TABLE,
    writer: "creator_web_budget_bubpa_shop189_operations", session: "creator_bubpa_cauto_auto_budget_sessions",
    attempt: "creator_bubpa_cauto_auto_budget_attempts", writerIndex: "creator_web_budget_bubpa_shop189_one_active_fence",
    sessionIndex: "creator_bubpa_cauto_auto_budget_one_open_session", triggerName: "creator_budget_unknown_recovery_immutable" },
  [CREATOR_BUDGET_MYU_RECOVERY_CLIENT]: { advertiser: CREATOR_BUDGET_MYU_RECOVERY_ADVERTISER, table: CREATOR_BUDGET_MYU_RECOVERY_TABLE,
    writer: "creator_web_budget_myushop4_operations", session: "creator_myu_cauto_auto_budget_sessions",
    attempt: "creator_myu_cauto_auto_budget_attempts", writerIndex: "creator_web_budget_myushop4_one_active_fence",
    sessionIndex: "creator_myu_cauto_auto_budget_one_open_session", triggerName: "creator_budget_myu_unknown_recovery_immutable" },
} as const;
function recoveryScope(clientId: CreatorBudgetRecoveryClient) {
  if (!isCreatorBudgetRecoveryClient(clientId)) throw new Error("CREATOR_BUDGET_RECOVERY_SCOPE_UNSUPPORTED");
  return SCOPES[clientId];
}
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const ID = /^[1-9]\d{5,30}$/;
const HASH = /^[a-f\d]{64}$/;
const MAX = 100_000_000_000;

export interface CreatorBudgetRecoveryRequest {
  recoveryId: string; oldOperationId: string; oldCampaignId: string; newCampaignId: string; acknowledgedUnknown: true;
}
export interface CreatorBudgetRecoveryEvidence {
  clientId: CreatorBudgetRecoveryClient;
  advertiserId: string; identityFingerprint: string; observedAt: string;
  oldCampaignId: string; oldOperationStatus: "DISABLE"; oldListOperationStatus: "DISABLE"; oldBudgetMinor: number;
  newCampaignId: string; newOperationStatus: "ENABLE"; newListOperationStatus: "ENABLE"; soleEnabledCampaignId: string;
  newBudgetMinor: number; newFingerprint: string; newSettingsFingerprint: string; newNonRoiSettingsFingerprint: string;
  newScheduleStartAt: string; newScheduleEndAt: string | null; nativeAutoState: "DISABLED" | "UNKNOWN";
}
export interface CreatorBudgetRecoveryLeaseRequest {
  recoveryId: string; operatorUserId: number; oldOperationId: string; oldCampaignId: string; newCampaignId: string;
  revision: number; acknowledgedUnknown: true;
}
export interface CreatorBudgetRecoveryReceipt {
  schemaVersion: 1; clientId: CreatorBudgetRecoveryClient; recoveryId: string;
  oldOperationId: string; oldCampaignId: string; newCampaignId: string;
  status: "QUARANTINED"; historicalOutcome: "OUTCOME_UNKNOWN"; locked: boolean;
}
export interface CreatorBudgetRecoveryRecord extends CreatorBudgetRecoveryRequest {
  clientId: CreatorBudgetRecoveryClient; operatorUserId: number; revision: number; oldSessionId: string;
  status: "STAGED" | "QUARANTINED"; historicalOutcome: "OUTCOME_UNKNOWN";
  initialEvidence: CreatorBudgetRecoveryEvidence; finalEvidence: CreatorBudgetRecoveryEvidence | null;
  receipt: CreatorBudgetRecoveryReceipt | null; stagedAt: string; quarantinedAt: string | null;
}
type Runner = { query(sql: string, parameters?: unknown[]): Promise<unknown> };
function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("CREATOR_BUDGET_RECOVERY_STORE_SHAPE");
  return (Array.isArray(value[0]) ? value[0] : value) as Record<string, unknown>[];
}
const positive = (n: unknown, max = MAX): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;
const exactKeys = (value: unknown, keys: readonly string[]) => !!value && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");
const iso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const stamp = (value: unknown) => value instanceof Date ? value.toISOString() : iso(value) ? value : (() => { throw new Error("CREATOR_BUDGET_RECOVERY_STORE_SHAPE"); })();
function jsonObject<T>(value: unknown): T {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("CREATOR_BUDGET_RECOVERY_STORE_SHAPE");
  return parsed as T;
}
export function validCreatorBudgetRecoveryRequest(value: CreatorBudgetRecoveryRequest, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT): boolean {
  // Records contain extra audited fields; validate only the request projection.
  return isCreatorBudgetRecoveryClient(clientId) && !!value && UUID.test(value.recoveryId) && UUID.test(value.oldOperationId) && ID.test(value.oldCampaignId) &&
    ID.test(value.newCampaignId) && value.oldCampaignId !== value.newCampaignId && value.acknowledgedUnknown === true &&
    (clientId !== CREATOR_BUDGET_MYU_RECOVERY_CLIENT ||
      (value.oldCampaignId === CREATOR_BUDGET_MYU_RECOVERY_OLD_CAMPAIGN && value.oldOperationId === CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION));
}
export function validCreatorBudgetRecoveryEvidence(value: CreatorBudgetRecoveryEvidence, request: CreatorBudgetRecoveryRequest, at: Date,
  clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT): boolean {
  if (!validCreatorBudgetRecoveryRequest(request, clientId)) return false;
  if (!exactKeys(value, ["clientId", "advertiserId", "identityFingerprint", "observedAt", "oldCampaignId", "oldOperationStatus", "oldListOperationStatus", "oldBudgetMinor",
    "newCampaignId", "newOperationStatus", "newListOperationStatus", "soleEnabledCampaignId", "newBudgetMinor", "newFingerprint", "newSettingsFingerprint",
    "newNonRoiSettingsFingerprint", "newScheduleStartAt", "newScheduleEndAt", "nativeAutoState"]) || value.clientId !== clientId || value.advertiserId !== recoveryScope(clientId).advertiser ||
    !HASH.test(value.identityFingerprint) || !iso(value.observedAt) || !Number.isFinite(at.getTime())) return false;
  const age = at.getTime() - Date.parse(value.observedAt), start = Date.parse(value.newScheduleStartAt);
  const end = value.newScheduleEndAt === null ? Infinity : Date.parse(value.newScheduleEndAt);
  return age >= 0 && age <= 20_000 && value.oldCampaignId === request.oldCampaignId && value.newCampaignId === request.newCampaignId &&
    value.oldOperationStatus === "DISABLE" && value.oldListOperationStatus === "DISABLE" && positive(value.oldBudgetMinor) &&
    value.newOperationStatus === "ENABLE" && value.newListOperationStatus === "ENABLE" && value.soleEnabledCampaignId === request.newCampaignId &&
    positive(value.newBudgetMinor) && HASH.test(value.newFingerprint) && HASH.test(value.newSettingsFingerprint) && HASH.test(value.newNonRoiSettingsFingerprint) &&
    iso(value.newScheduleStartAt) && (value.newScheduleEndAt === null || iso(value.newScheduleEndAt)) && Number.isFinite(start) && end > start && end > at.getTime() &&
    (value.nativeAutoState === "DISABLED" || value.nativeAutoState === "UNKNOWN");
}
export function validCreatorBudgetRecoveryReceipt(value: CreatorBudgetRecoveryReceipt, record: CreatorBudgetRecoveryRecord): boolean {
  return exactKeys(value, ["schemaVersion", "clientId", "recoveryId", "oldOperationId", "oldCampaignId", "newCampaignId", "status", "historicalOutcome", "locked"]) &&
    value.schemaVersion === 1 && value.clientId === record.clientId && value.recoveryId === record.recoveryId &&
    value.oldOperationId === record.oldOperationId && value.oldCampaignId === record.oldCampaignId && value.newCampaignId === record.newCampaignId &&
    value.status === "QUARANTINED" && value.historicalOutcome === "OUTCOME_UNKNOWN" && typeof value.locked === "boolean";
}
function record(row: Record<string, unknown>, clientId: CreatorBudgetRecoveryClient): CreatorBudgetRecoveryRecord {
  const result: CreatorBudgetRecoveryRecord = {
    recoveryId: String(row.recovery_id), oldOperationId: String(row.old_operation_id), oldCampaignId: String(row.old_campaign_id),
    newCampaignId: String(row.new_campaign_id), acknowledgedUnknown: true, clientId: row.client_id as CreatorBudgetRecoveryClient,
    operatorUserId: Number(row.operator_user_id), revision: Number(row.policy_revision), oldSessionId: String(row.old_session_id),
    status: row.status as CreatorBudgetRecoveryRecord["status"], historicalOutcome: "OUTCOME_UNKNOWN",
    initialEvidence: jsonObject<CreatorBudgetRecoveryEvidence>(row.initial_evidence),
    finalEvidence: row.final_evidence == null ? null : jsonObject<CreatorBudgetRecoveryEvidence>(row.final_evidence),
    receipt: row.control_plane_receipt == null ? null : jsonObject<CreatorBudgetRecoveryReceipt>(row.control_plane_receipt),
    stagedAt: stamp(row.staged_at), quarantinedAt: row.quarantined_at == null ? null : stamp(row.quarantined_at),
  };
  if (!validCreatorBudgetRecoveryRequest(result, clientId) || result.clientId !== clientId || !positive(result.operatorUserId, Number.MAX_SAFE_INTEGER) ||
    !positive(result.revision, Number.MAX_SAFE_INTEGER) || !UUID.test(result.oldSessionId) || !["STAGED", "QUARANTINED"].includes(result.status) ||
    (result.status === "QUARANTINED" && (!result.finalEvidence || !result.receipt || !result.quarantinedAt))) throw new Error("CREATOR_BUDGET_RECOVERY_STORE_SHAPE");
  return result;
}
function schemaSql(clientId: CreatorBudgetRecoveryClient) {
  const { table, triggerName } = recoveryScope(clientId);
  return `CREATE TABLE IF NOT EXISTS ${table} (
  recovery_id uuid PRIMARY KEY,client_id text NOT NULL UNIQUE CHECK(client_id='${clientId}'),
  operator_user_id bigint NOT NULL CHECK(operator_user_id>0),old_operation_id uuid NOT NULL UNIQUE,old_session_id uuid NOT NULL UNIQUE,
  old_campaign_id text NOT NULL CHECK(old_campaign_id ~ '^[1-9][0-9]{5,30}$'),new_campaign_id text NOT NULL CHECK(new_campaign_id ~ '^[1-9][0-9]{5,30}$'),
  policy_revision bigint NOT NULL CHECK(policy_revision>0),acknowledged_unknown boolean NOT NULL CHECK(acknowledged_unknown),
  historical_outcome text NOT NULL CHECK(historical_outcome='OUTCOME_UNKNOWN'),status text NOT NULL CHECK(status IN ('STAGED','QUARANTINED')),
  old_writer_snapshot jsonb NOT NULL,old_session_snapshot jsonb NOT NULL,initial_evidence jsonb NOT NULL,initial_evidence_sha256 text NOT NULL CHECK(initial_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  final_evidence jsonb,control_plane_receipt jsonb,staged_at timestamptz NOT NULL DEFAULT clock_timestamp(),quarantined_at timestamptz,
  CHECK(old_campaign_id<>new_campaign_id),
  ${clientId === CREATOR_BUDGET_MYU_RECOVERY_CLIENT ? `CHECK(old_campaign_id='${CREATOR_BUDGET_MYU_RECOVERY_OLD_CAMPAIGN}'
    AND old_operation_id='${CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION}'::uuid),` : ""}
  CHECK((status='STAGED' AND final_evidence IS NULL AND control_plane_receipt IS NULL AND quarantined_at IS NULL) OR
    (status='QUARANTINED' AND final_evidence IS NOT NULL AND control_plane_receipt IS NOT NULL AND quarantined_at IS NOT NULL))
);
CREATE OR REPLACE FUNCTION ${triggerName}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CREATOR_BUDGET_RECOVERY_IMMUTABLE'; END IF;
  IF OLD.status='QUARANTINED' OR NEW.status<>'QUARANTINED' OR
    (to_jsonb(OLD)-ARRAY['status','final_evidence','control_plane_receipt','quarantined_at']) IS DISTINCT FROM
    (to_jsonb(NEW)-ARRAY['status','final_evidence','control_plane_receipt','quarantined_at']) THEN
    RAISE EXCEPTION 'CREATOR_BUDGET_RECOVERY_IMMUTABLE';
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='${table}'::regclass AND tgname='${triggerName}') THEN
    CREATE TRIGGER ${triggerName} BEFORE UPDATE OR DELETE ON ${table}
      FOR EACH ROW EXECUTE FUNCTION ${triggerName}();
  END IF;
END $$;`;
}
const normalize = (value: unknown) => String(value).replace(/::text/g, "").replace(/\s|\(|\)/g, "");
async function upgradeIndex(runner: Runner, table: string, name: string, oldPredicate: string) {
  const indexes = rows(await runner.query(`SELECT i.indisunique,i.indisvalid,i.indisready,i.indnkeyatts,i.indnatts,t.relname AS table_name,a.amname,
    ARRAY(SELECT att.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num,ord)
      LEFT JOIN pg_attribute att ON att.attrelid=i.indrelid AND att.attnum=k.num ORDER BY k.ord) AS columns,
    pg_get_expr(i.indpred,i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_class t ON t.oid=i.indrelid
      JOIN pg_am a ON a.oid=x.relam WHERE x.oid=to_regclass($1)`, [name]));
  const found = indexes[0], newer = `(${oldPredicate}) AND quarantined_by_recovery_id IS NULL`;
  if (indexes.length !== 1 || !found.indisunique || !found.indisvalid || !found.indisready || Number(found.indnkeyatts) !== 1 || Number(found.indnatts) !== 1 ||
    found.table_name !== table || found.amname !== "btree" || !Array.isArray(found.columns) || found.columns.join(",") !== "client_id" ||
    ![normalize(oldPredicate), normalize(newer)].includes(normalize(found.predicate))) throw new Error("CREATOR_BUDGET_RECOVERY_INDEX_UNEXPECTED");
  if (normalize(found.predicate) === normalize(newer)) return;
  await runner.query(`DROP INDEX ${name}`);
  await runner.query(`CREATE UNIQUE INDEX ${name} ON ${table}(client_id) WHERE ${newer}`);
}
export async function ensureCreatorBudgetRecoveryWriterSchema(runner: Runner, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT) {
  const { table, writer, writerIndex } = recoveryScope(clientId);
  await runner.query(schemaSql(clientId));
  await runner.query(`LOCK TABLE ${writer} IN SHARE ROW EXCLUSIVE MODE`);
  await runner.query(`ALTER TABLE ${writer} ADD COLUMN IF NOT EXISTS quarantined_by_recovery_id uuid REFERENCES ${table}(recovery_id)
    CHECK(quarantined_by_recovery_id IS NULL OR (status='OUTCOME_UNKNOWN' AND observed_budget_minor IS NULL AND observed_fingerprint IS NULL))`);
  await upgradeIndex(runner, writer, writerIndex, "status = ANY (ARRAY['PROCESSING'::text, 'OUTCOME_UNKNOWN'::text])");
}
export async function ensureCreatorBudgetRecoverySessionSchema(runner: Runner, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT) {
  const { table, session, sessionIndex } = recoveryScope(clientId);
  await runner.query(schemaSql(clientId));
  await runner.query(`LOCK TABLE ${session} IN SHARE ROW EXCLUSIVE MODE`);
  await runner.query(`ALTER TABLE ${session} ADD COLUMN IF NOT EXISTS quarantined_by_recovery_id uuid REFERENCES ${table}(recovery_id)
    CHECK(quarantined_by_recovery_id IS NULL OR (status='STOPPED' AND last_outcome='OUTCOME_UNKNOWN' AND operation_id IS NOT NULL))`);
  await upgradeIndex(runner, session, sessionIndex, "status <> 'STOPPED'::text OR operation_id IS NOT NULL");
}
// SQL arguments below are code-owned column/placeholder expressions, never request data.
export function creatorBudgetRecoveryCandidateAllowedSql(campaign: string, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT): string {
  const { table } = recoveryScope(clientId);
  return `(NOT EXISTS(SELECT 1 FROM ${table} r WHERE r.client_id='${clientId}') OR
    EXISTS(SELECT 1 FROM ${table} r WHERE r.client_id='${clientId}' AND r.status='QUARANTINED' AND r.new_campaign_id=${campaign}))`;
}
export function creatorBudgetRecoveryQuarantinedWriterSql(alias: string, campaign: string, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT): string {
  return `EXISTS(SELECT 1 FROM ${recoveryScope(clientId).table} r WHERE r.recovery_id=${alias}.quarantined_by_recovery_id
    AND r.client_id=${alias}.client_id AND r.status='QUARANTINED' AND r.old_operation_id=${alias}.operation_id
    AND r.old_campaign_id=${alias}.campaign_id AND ${alias}.status='OUTCOME_UNKNOWN' AND r.new_campaign_id=${campaign})`;
}
export function creatorBudgetRecoveryQuarantinedSessionSql(alias: string, clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT): string {
  return `(${alias}.status='STOPPED' AND ${alias}.last_outcome='OUTCOME_UNKNOWN' AND EXISTS(SELECT 1 FROM ${recoveryScope(clientId).table} r
    WHERE r.recovery_id=${alias}.quarantined_by_recovery_id AND r.client_id=${alias}.client_id AND r.status='QUARANTINED'
      AND r.old_session_id=${alias}.session_id AND r.old_operation_id=${alias}.operation_id AND r.old_campaign_id=${alias}.campaign_id))`;
}
function sameRequest(row: CreatorBudgetRecoveryRecord, actor: number, input: CreatorBudgetRecoveryRequest) {
  return row.recoveryId === input.recoveryId && row.operatorUserId === actor && row.oldOperationId === input.oldOperationId &&
    row.oldCampaignId === input.oldCampaignId && row.newCampaignId === input.newCampaignId;
}

export function createCreatorBudgetRecoveryStore(database: CreatorWebBudgetDatabase, now = () => new Date(),
  clientId: CreatorBudgetRecoveryClient = CREATOR_BUDGET_RECOVERY_CLIENT) {
  const { table: recoveryTable, writer: WRITER, session: SESSION, attempt: ATTEMPT } = recoveryScope(clientId);
  async function run<T>(work: (runner: Runner) => Promise<T>): Promise<T> {
    const runner = database.createQueryRunner(); let begun = false;
    try {
      await runner.connect(); await runner.query("BEGIN"); begun = true;
      await runner.query("SET LOCAL lock_timeout='3s'"); await runner.query("SET LOCAL statement_timeout='5s'"); await runner.query("SET LOCAL synchronous_commit='on'");
      const result = await work(runner); await runner.query("COMMIT"); begun = false; return result;
    } catch (error) { if (begun) { try { await runner.query("ROLLBACK"); } catch { /* Keep both fences on ambiguous commit. */ } } throw error;
    } finally { try { await runner.release(); } catch { /* No connection metadata. */ } }
  }
  async function getIn(runner: Runner, recoveryId: string, lock = false) {
    const found = rows(await runner.query(`SELECT * FROM ${recoveryTable} WHERE recovery_id=$1 AND client_id=$2 ${lock ? "FOR UPDATE" : ""}`, [recoveryId, clientId]));
    return found.length === 1 ? record(found[0], clientId) : null;
  }
  async function lockedHistory(runner: Runner, input: CreatorBudgetRecoveryRequest) {
    // A common table lock order also excludes a simultaneous legacy writer/session mutation.
    await runner.query(`LOCK TABLE ${WRITER},${SESSION},${ATTEMPT} IN SHARE ROW EXCLUSIVE MODE`);
    const writers = rows(await runner.query(`SELECT * FROM ${WRITER} WHERE client_id=$1 AND status IN ('PROCESSING','OUTCOME_UNKNOWN')
      AND quarantined_by_recovery_id IS NULL FOR UPDATE`, [clientId]));
    const old = writers[0];
    if (writers.length !== 1 || old.operation_id !== input.oldOperationId || old.campaign_id !== input.oldCampaignId || old.status !== "OUTCOME_UNKNOWN" ||
      old.mode !== "live" || old.source !== "auto" || old.observed_budget_minor !== null || old.observed_fingerprint !== null || old.reserved_at == null) throw new Error("CREATOR_BUDGET_RECOVERY_WRITER_MISMATCH");
    const sessions = rows(await runner.query(`SELECT * FROM ${SESSION} WHERE client_id=$1 AND (status<>'STOPPED' OR operation_id IS NOT NULL)
      AND quarantined_by_recovery_id IS NULL FOR UPDATE`, [clientId]));
    const stopped = sessions[0];
    if (sessions.length !== 1 || stopped.operation_id !== input.oldOperationId || stopped.campaign_id !== input.oldCampaignId || stopped.status !== "STOPPED" ||
      stopped.last_outcome !== "OUTCOME_UNKNOWN" || stopped.owner_id !== old.owner_id || stopped.baseline_fingerprint !== old.fingerprint ||
      (clientId === CREATOR_BUDGET_MYU_RECOVERY_CLIENT && stopped.stop_reason !== "OPERATOR_STOPPED") ||
      String(stopped.baseline_budget_minor) !== String(old.current_budget_minor) || String(stopped.policy_revision) !== String(old.policy_revision)) throw new Error("CREATOR_BUDGET_RECOVERY_SESSION_MISMATCH");
    const attempts = rows(await runner.query(`SELECT * FROM ${ATTEMPT} WHERE client_id=$1 AND operation_id=$2 AND session_id=$3 AND campaign_id=$4
      AND baseline_fingerprint=$5 AND target_budget_minor=$6 AND NOT retry_released`,
    [clientId, input.oldOperationId, stopped.session_id, input.oldCampaignId, old.fingerprint, old.target_budget_minor]));
    if (attempts.length !== 1) throw new Error("CREATOR_BUDGET_RECOVERY_ATTEMPT_MISMATCH");
    if (clientId === CREATOR_BUDGET_MYU_RECOVERY_CLIENT) {
      const handoffs = rows(await runner.query(`SELECT owner_id, policy_revision, phase, outcome FROM ${CREATOR_BUDGET_HANDOFF_TABLE}
        WHERE client_id=$1 AND operation_id=$2 FOR SHARE`, [clientId, input.oldOperationId]));
      if (handoffs.length > 1 || handoffs.some(row => row.phase !== "ACKED" || row.outcome !== "OUTCOME_UNKNOWN" ||
        String(row.owner_id) !== String(old.owner_id) || String(row.policy_revision) !== String(old.policy_revision))) {
        throw new Error("CREATOR_BUDGET_RECOVERY_HANDOFF_UNSETTLED");
      }
    }
    if (rows(await runner.query(`SELECT 1 FROM ${WRITER} WHERE client_id=$1 AND status='PREPARED' AND expires_at>clock_timestamp() LIMIT 1`,
      [clientId])).length) throw new Error("CREATOR_BUDGET_RECOVERY_COMPETING_PROPOSAL");
    return { old, stopped };
  }
  return {
    async ensureSchema() { await run(async runner => { await ensureCreatorBudgetRecoveryWriterSchema(runner, clientId); await ensureCreatorBudgetRecoverySessionSchema(runner, clientId); }); },
    async get(recoveryId: string) { if (!UUID.test(recoveryId)) return null; return run(runner => getIn(runner, recoveryId)); },
    async getForOldOperation(oldOperationId: string) {
      if (!UUID.test(oldOperationId) ||
        (clientId === CREATOR_BUDGET_MYU_RECOVERY_CLIENT && oldOperationId !== CREATOR_BUDGET_MYU_RECOVERY_OLD_OPERATION)) return null;
      return run(async runner => {
        const found = rows(await runner.query(`SELECT * FROM ${recoveryTable} WHERE client_id=$1 AND old_operation_id=$2`, [clientId, oldOperationId]));
        return found.length === 1 ? record(found[0], clientId) : null;
      });
    },
    async stage(operatorUserId: number, input: CreatorBudgetRecoveryRequest, evidence: CreatorBudgetRecoveryEvidence) {
      if (!positive(operatorUserId, Number.MAX_SAFE_INTEGER) || !validCreatorBudgetRecoveryEvidence(evidence, input, now(), clientId)) throw new Error("CREATOR_BUDGET_RECOVERY_EVIDENCE_UNVERIFIED");
      return run(async runner => {
        const existing = await getIn(runner, input.recoveryId);
        if (existing) { if (!sameRequest(existing, operatorUserId, input)) throw new Error("CREATOR_BUDGET_RECOVERY_ID_CONFLICT"); return existing; }
        const { old, stopped } = await lockedHistory(runner, input);
        if (String(old.owner_id) !== String(operatorUserId)) throw new Error("CREATOR_BUDGET_RECOVERY_OWNER_MISMATCH");
        const concurrent = await getIn(runner, input.recoveryId);
        if (concurrent) { if (!sameRequest(concurrent, operatorUserId, input)) throw new Error("CREATOR_BUDGET_RECOVERY_ID_CONFLICT"); return concurrent; }
        if (!validCreatorBudgetRecoveryEvidence(evidence, input, now(), clientId)) throw new Error("CREATOR_BUDGET_RECOVERY_EVIDENCE_UNVERIFIED");
        const inserted = rows(await runner.query(`INSERT INTO ${recoveryTable}
          (recovery_id,client_id,operator_user_id,old_operation_id,old_session_id,old_campaign_id,new_campaign_id,policy_revision,acknowledged_unknown,
           historical_outcome,status,old_writer_snapshot,old_session_snapshot,initial_evidence,initial_evidence_sha256)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,'OUTCOME_UNKNOWN','STAGED',$9::jsonb,$10::jsonb,$11::jsonb,$12) RETURNING *`,
        [input.recoveryId, clientId, operatorUserId, input.oldOperationId, stopped.session_id, input.oldCampaignId, input.newCampaignId,
          old.policy_revision, JSON.stringify(old), JSON.stringify(stopped), JSON.stringify(evidence), createHash("sha256").update(JSON.stringify(evidence)).digest("hex")]));
        if (inserted.length !== 1) throw new Error("CREATOR_BUDGET_RECOVERY_STAGE_FAILED"); return record(inserted[0], clientId);
      });
    },
    async finalize(recoveryId: string, receipt: CreatorBudgetRecoveryReceipt, evidence: CreatorBudgetRecoveryEvidence) {
      if (!UUID.test(recoveryId)) throw new Error("CREATOR_BUDGET_RECOVERY_INPUT_INVALID");
      return run(async runner => {
        const audit = await getIn(runner, recoveryId, true);
        if (!audit || !validCreatorBudgetRecoveryReceipt(receipt, audit)) throw new Error("CREATOR_BUDGET_RECOVERY_RECEIPT_UNVERIFIED");
        if (audit.status === "QUARANTINED") return audit;
        if (receipt.locked || !validCreatorBudgetRecoveryEvidence(evidence, audit, now(), clientId) ||
          evidence.identityFingerprint !== audit.initialEvidence.identityFingerprint) throw new Error("CREATOR_BUDGET_RECOVERY_EVIDENCE_UNVERIFIED");
        const { old, stopped } = await lockedHistory(runner, audit);
        if (String(old.policy_revision) !== String(audit.revision) || stopped.session_id !== audit.oldSessionId) throw new Error("CREATOR_BUDGET_RECOVERY_HISTORY_CHANGED");
        const snapshots = rows(await runner.query(`SELECT old_writer_snapshot,old_session_snapshot FROM ${recoveryTable} WHERE recovery_id=$1 AND client_id=$2`, [recoveryId, clientId]))[0];
        const stableHistory = (value: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.entries(value)
          .filter(([key]) => key !== "updated_at" && key !== "quarantined_by_recovery_id").sort(([a], [b]) => a.localeCompare(b))));
        if (!snapshots || stableHistory(old) !== stableHistory(jsonObject<Record<string, unknown>>(snapshots.old_writer_snapshot)) ||
          stableHistory(stopped) !== stableHistory(jsonObject<Record<string, unknown>>(snapshots.old_session_snapshot)) ||
          !validCreatorBudgetRecoveryEvidence(evidence, audit, now(), clientId)) throw new Error("CREATOR_BUDGET_RECOVERY_HISTORY_CHANGED");
        const updated = rows(await runner.query(`UPDATE ${recoveryTable} SET status='QUARANTINED',final_evidence=$2::jsonb,
          control_plane_receipt=$3::jsonb,quarantined_at=clock_timestamp() WHERE recovery_id=$1 AND status='STAGED' RETURNING *`,
        [recoveryId, JSON.stringify(evidence), JSON.stringify(receipt)]));
        if (updated.length !== 1) throw new Error("CREATOR_BUDGET_RECOVERY_FINALIZE_CONFLICT");
        const writer = rows(await runner.query(`UPDATE ${WRITER} SET quarantined_by_recovery_id=$1 WHERE operation_id=$2 AND client_id=$3
          AND campaign_id=$4 AND status='OUTCOME_UNKNOWN' AND quarantined_by_recovery_id IS NULL RETURNING operation_id`,
        [recoveryId, audit.oldOperationId, audit.clientId, audit.oldCampaignId]));
        const session = rows(await runner.query(`UPDATE ${SESSION} SET quarantined_by_recovery_id=$1 WHERE session_id=$2 AND client_id=$3
          AND operation_id=$4 AND campaign_id=$5 AND status='STOPPED' AND last_outcome='OUTCOME_UNKNOWN' AND quarantined_by_recovery_id IS NULL RETURNING session_id`,
        [recoveryId, audit.oldSessionId, audit.clientId, audit.oldOperationId, audit.oldCampaignId]));
        if (writer.length !== 1 || session.length !== 1) throw new Error("CREATOR_BUDGET_RECOVERY_ANNOTATION_FAILED"); return record(updated[0], clientId);
      });
    },
  };
}
