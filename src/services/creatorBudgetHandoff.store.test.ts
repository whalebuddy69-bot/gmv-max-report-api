import { afterEach,describe,expect,it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { createCreatorWebBudgetStore } from "./creatorWebBudget.store";
import { createCreatorBudgetHandoffStore,CREATOR_BUDGET_HANDOFF_TABLE as TABLE,
  CREATOR_BUDGET_MYU_HANDOFF_CAMPAIGNS as MYU_CAMPAIGNS } from "./creatorBudgetHandoff.store";
import type { WebBudgetProposal } from "./creatorWebBudget.service";

const databases:PGlite[]=[];
afterEach(async()=>{for(const db of databases.splice(0))await db.close();});
function setup(){
  const db=new PGlite();databases.push(db);const events:string[]=[];let failTerminalQueue=false;
  const database={createQueryRunner:()=>({connect:async()=>{},release:async()=>{},query:async(sql:string,args?:unknown[])=>{
    events.push(sql);
    if(failTerminalQueue&&sql.includes(`UPDATE ${TABLE}`)&&sql.includes("SET phase='PENDING'")){
      failTerminalQueue=false;throw new Error("private SQL driver detail");
    }
    if(sql.includes("CREATE TABLE")){await db.exec(sql);return [];}
    const result=await db.query(sql,args);return sql.trimStart().startsWith("UPDATE")?[result.rows,result.affectedRows??0]:result.rows;
  }})};
  return {db,database,events,writer:createCreatorWebBudgetStore(database),outbox:createCreatorBudgetHandoffStore(database),
    failQueue:()=>{failTerminalQueue=true;}};
}
function proposal():WebBudgetProposal{return {operationId:randomUUID(),ownerId:27,mode:"live",campaignId:"1882251852447906",reportingDate:"2026-11-27",
  currentBudgetMinor:120_000,targetBudgetMinor:150_000,projectedClientSpendMinor:150_000,
  cap:{revision:3,campaignCapMinor:200_000,clientDailyCapMinor:300_000,readAt:new Date().toISOString(),locked:false},
  fingerprint:"a".repeat(64),expiresAt:new Date(Date.now()+120_000).toISOString()};}
const verified={status:"APPLIED_VERIFIED" as const,reason:"EXACT_PROVIDER_READBACK",observedBudgetMinor:150_000,observedFingerprint:"b".repeat(64)};
// Literal Nov 27 production schema: never derive the upgrade fixture from the new schema.
const PUBLISHED_NINE_SCHEMA=`
CREATE TABLE creator_budget_terminal_handoffs (
  client_id text NOT NULL CHECK (client_id IN ('punpan_020','srihiw','nnshop5719','ashopbytheta','myushop4','bubpa_shop189','koolkool888','boomkan','luckyandrich59')),
  operation_id uuid NOT NULL,
  owner_id bigint NOT NULL CHECK (owner_id > 0),
  policy_revision bigint NOT NULL CHECK (policy_revision > 0),
  cancellation_campaign_id text CHECK (cancellation_campaign_id IS NULL OR (client_id='bubpa_shop189' AND cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$')),
  phase text NOT NULL DEFAULT 'INTENT' CHECK (phase IN ('INTENT','PENDING','ACKED')),
  outcome text CHECK (outcome IN ('NOT_SENT','PROVIDER_REJECTED','APPLIED_VERIFIED','OUTCOME_UNKNOWN')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1000000),
  last_failure_code text CHECK (last_failure_code IN ('CONTROL_HANDOFF_UNAVAILABLE','CONTROL_HANDOFF_UNCONFIGURED')),
  claim_id uuid, claimed_until timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz, PRIMARY KEY (client_id, operation_id),
  CHECK ((phase='INTENT' AND outcome IS NULL) OR (phase IN ('PENDING','ACKED') AND outcome IS NOT NULL)),
  CHECK ((claim_id IS NULL) = (claimed_until IS NULL)), CHECK ((phase='ACKED') = (acknowledged_at IS NOT NULL))
);
CREATE INDEX creator_budget_terminal_handoffs_pending ON creator_budget_terminal_handoffs(client_id,next_attempt_at) WHERE phase='PENDING';`;
const publishedScopes=["punpan_020","srihiw","nnshop5719","ashopbytheta","myushop4","bubpa_shop189","koolkool888","boomkan","luckyandrich59"];
const checks=(db:PGlite)=>db.query(`SELECT conname,pg_get_expr(conbin,conrelid) AS expression,convalidated
  FROM pg_constraint WHERE conrelid='creator_budget_terminal_handoffs'::regclass AND contype='c' ORDER BY conname`).then(value=>value.rows);
const snapshot=(db:PGlite)=>db.query(`SELECT to_jsonb(h) AS row FROM ${TABLE} h ORDER BY client_id,operation_id`).then(value=>value.rows);

describe("published nine-to-ten handoff scope migration",()=>{
  it("preserves every prior scope's exact intent, outcome, retry and claim history before adding Allmars77",async()=>{
    const h=setup();await h.db.exec(PUBLISHED_NINE_SCHEMA);
    for(const [index,scope]of publishedScopes.entries()){
      const phase=index%3===0?"INTENT":index%3===1?"PENDING":"ACKED";
      const outcome=phase==="INTENT"?null:["OUTCOME_UNKNOWN","APPLIED_VERIFIED","NOT_SENT","PROVIDER_REJECTED"][index%4];
      await h.db.query(`INSERT INTO ${TABLE}(client_id,operation_id,owner_id,policy_revision,cancellation_campaign_id,
        phase,outcome,attempts,last_failure_code,claim_id,claimed_until,next_attempt_at,created_at,updated_at,acknowledged_at)
        VALUES($1,$2,27,3,$3,$4,$5,$6,$7,$8,$9,'2026-11-27T01:00:00Z','2026-11-27T00:00:00Z','2026-11-27T00:30:00Z',$10)`,
      [scope,randomUUID(),scope==="bubpa_shop189"?"1882251852447906":null,phase,outcome,index,
        phase==="PENDING"?"CONTROL_HANDOFF_UNAVAILABLE":null,phase==="PENDING"?randomUUID():null,
        phase==="PENDING"?"2026-11-27T01:05:00Z":null,phase==="ACKED"?"2026-11-27T00:30:00Z":null]);
    }
    const before=await snapshot(h.db),oldChecks=await checks(h.db);
    expect(oldChecks.find(row=>row.conname==="creator_budget_terminal_handoffs_check")).toEqual({
      conname:"creator_budget_terminal_handoffs_check",convalidated:true,
      expression:"((cancellation_campaign_id IS NULL) OR ((client_id = 'bubpa_shop189'::text) AND (cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$'::text)))",
    });
    const indexBefore=(await h.db.query("SELECT oid FROM pg_class WHERE relname='creator_budget_terminal_handoffs_pending'")).rows;
    await h.outbox.ensureSchema();await h.outbox.ensureSchema();
    expect(await snapshot(h.db)).toEqual(before);
    expect((await h.db.query("SELECT oid FROM pg_class WHERE relname='creator_budget_terminal_handoffs_pending'")).rows).toEqual(indexBefore);
    const nextChecks=await checks(h.db);
    expect(nextChecks.filter(row=>row.conname!=="creator_budget_terminal_handoffs_scope_v2"))
      .toEqual(oldChecks.filter(row=>row.conname!=="creator_budget_terminal_handoffs_client_id_check"));
    expect(nextChecks.find(row=>row.conname==="creator_budget_terminal_handoffs_scope_v2")?.expression).toContain("'allmars77'::text");
    const writer=createCreatorWebBudgetStore(h.database,"allmars77"),row=proposal();await writer.ensureSchema();
    expect(await writer.get(row.ownerId,row.operationId)).toBeNull();expect(await writer.hasFence()).toBe(false);
    await writer.create(row);await writer.reserve(row.ownerId,row.operationId,"live");await writer.markLeaseAttempted(row.ownerId,row.operationId);
    await writer.finish(row.ownerId,row.operationId,verified);
    const item=await h.outbox.claim("allmars77",row.operationId);
    expect(item).toMatchObject({clientId:"allmars77",operationId:row.operationId,outcome:"APPLIED_VERIFIED"});
    expect(await h.outbox.claim("luckyandrich59",row.operationId)).toBeNull();
    await expect(h.db.query(`UPDATE ${TABLE} SET cancellation_campaign_id='1882251852447906' WHERE client_id='allmars77'`)).rejects.toMatchObject({code:"23514"});
    await h.outbox.acknowledge(item!);
    expect((await snapshot(h.db)).filter(value=>(value.row as {client_id:string}).client_id!=="allmars77")).toEqual(before);
  });

  it.each(["renamed","wrong-predicate","unvalidated","spoofed-new-version","missing-cancellation","changed-cancellation","renamed-cancellation","unvalidated-cancellation"])(
    "rejects a %s published guard and rolls back without changing audit history",async scenario=>{
      const h=setup();await h.db.exec(PUBLISHED_NINE_SCHEMA);
      await h.db.query(`INSERT INTO ${TABLE}(client_id,operation_id,owner_id,policy_revision,phase,outcome) VALUES('punpan_020',$1,27,3,'PENDING','OUTCOME_UNKNOWN')`,[randomUUID()]);
      const legacy="creator_budget_terminal_handoffs_client_id_check",cancel="creator_budget_terminal_handoffs_check";
      if(scenario==="renamed")await h.db.exec(`ALTER TABLE ${TABLE} RENAME CONSTRAINT ${legacy} TO unfamiliar_scope`);
      else if(scenario==="spoofed-new-version")await h.db.exec(`ALTER TABLE ${TABLE} RENAME CONSTRAINT ${legacy} TO creator_budget_terminal_handoffs_scope_v2`);
      else if(scenario==="missing-cancellation")await h.db.exec(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${cancel}`);
      else if(scenario==="changed-cancellation")await h.db.exec(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${cancel}; ALTER TABLE ${TABLE} ADD CONSTRAINT ${cancel} CHECK(cancellation_campaign_id IS NULL OR client_id='punpan_020')`);
      else if(scenario==="renamed-cancellation")await h.db.exec(`ALTER TABLE ${TABLE} RENAME CONSTRAINT ${cancel} TO creator_budget_terminal_handoffs_cancellation_campaign_id_check`);
      else if(scenario==="unvalidated-cancellation")await h.db.exec(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${cancel}; ALTER TABLE ${TABLE} ADD CONSTRAINT ${cancel}
        CHECK(cancellation_campaign_id IS NULL OR(client_id='bubpa_shop189' AND cancellation_campaign_id ~ '^[1-9][0-9]{5,30}$')) NOT VALID`);
      else await h.db.exec(`ALTER TABLE ${TABLE} DROP CONSTRAINT ${legacy}; ALTER TABLE ${TABLE} ADD CONSTRAINT ${legacy}
        CHECK(${scenario==="wrong-predicate"?"client_id<>'unconfigured'":`client_id IN (${publishedScopes.map(scope=>`'${scope}'`).join(",")})`}) ${scenario==="unvalidated"?"NOT VALID":""}`);
      const data=await snapshot(h.db),constraints=await checks(h.db);
      await expect(h.outbox.ensureSchema()).rejects.toThrow("HANDOFF_STORE_UNAVAILABLE");
      expect(h.events.at(-1)).toBe("ROLLBACK");expect(await snapshot(h.db)).toEqual(data);expect(await checks(h.db)).toEqual(constraints);
    });

  it.each(["extra-client-guard","hidden-old-name"])("rejects a correct current scope masked by %s",async scenario=>{
    const h=setup();await h.outbox.ensureSchema();
    await h.db.exec(scenario==="extra-client-guard"?`ALTER TABLE ${TABLE} ADD CONSTRAINT extra_client_guard CHECK(client_id<>'allmars77' OR owner_id>0) NOT VALID`:
      `ALTER TABLE ${TABLE} ADD CONSTRAINT creator_budget_terminal_handoffs_client_id_check CHECK(owner_id>0)`);
    const before=await checks(h.db);await expect(h.outbox.ensureSchema()).rejects.toThrow("HANDOFF_STORE_UNAVAILABLE");
    expect(await checks(h.db)).toEqual(before);
  });

  it("pins Myu cancellation to an existing exact handoff, never for other scopes or in the base column",async()=>{
    const h=setup();await h.outbox.ensureSchema();
    const id=randomUUID(), campaign="1882251852447906";
    await h.db.query(`INSERT INTO ${TABLE}(client_id,operation_id,owner_id,policy_revision,phase,outcome)
      VALUES('myushop4',$1,27,3,'PENDING','NOT_SENT'),('srihiw',$1,27,3,'PENDING','NOT_SENT')`,[id]);
    await expect(h.db.query(`INSERT INTO ${MYU_CAMPAIGNS}(client_id,operation_id,campaign_id)
      VALUES('srihiw',$1,$2)`,[id,campaign])).rejects.toMatchObject({code:"23514"});
    await expect(h.db.query(`INSERT INTO ${MYU_CAMPAIGNS}(client_id,operation_id,campaign_id)
      VALUES('myushop4',$1,$2)`,[randomUUID(),campaign])).rejects.toMatchObject({code:"23503"});
    await expect(h.db.query(`INSERT INTO ${TABLE}(client_id,operation_id,owner_id,policy_revision,cancellation_campaign_id)
      VALUES('myushop4',$1,27,3,$2)`,[randomUUID(),campaign])).rejects.toMatchObject({code:"23514"});
    await expect(h.db.query(`INSERT INTO ${MYU_CAMPAIGNS}(client_id,operation_id,campaign_id)
      VALUES('myushop4',$1,'BAD')`,[id])).rejects.toMatchObject({code:"23514"});
    await h.db.query(`INSERT INTO ${MYU_CAMPAIGNS}(client_id,operation_id,campaign_id)
      VALUES('myushop4',$1,$2)`,[id,campaign]);
    expect(await h.outbox.claim("myushop4",id)).toMatchObject({clientId:"myushop4",campaignId:campaign,outcome:"NOT_SENT"});
    expect(await h.outbox.claim("srihiw",id)).not.toHaveProperty("campaignId");
  });
});

describe("durable lease-intent and terminal outbox SQL",()=>{
  it("requires a committed owner-bound live PROCESSING CAS and never backfills existing terminal history",async()=>{
    const h=setup();await h.writer.ensureSchema();await h.outbox.ensureSchema();
    const row=proposal();await h.writer.create(row);
    expect(await h.writer.markLeaseAttempted(row.ownerId,row.operationId)).toBe(false);
    await h.writer.reserve(row.ownerId,row.operationId,"live");
    expect(await h.writer.markLeaseAttempted(row.ownerId+1,row.operationId)).toBe(false);
    expect(await h.writer.markLeaseAttempted(row.ownerId,row.operationId,row.campaignId)).toBe(false); // Ppan has no recovered campaign argument
    expect(await h.writer.markLeaseAttempted(row.ownerId,row.operationId)).toBe(true);
    expect(h.events.at(-1)).toBe("COMMIT");
    expect(await h.writer.get(row.ownerId,row.operationId)).toMatchObject({status:"PROCESSING",leaseHandoff:"INTENT"});
    expect(await h.writer.markLeaseAttempted(row.ownerId,row.operationId)).toBe(false);
    expect(await h.outbox.claim("punpan_020")).toBeNull(); // INTENT is never a send or handoff job
    await h.writer.finish(row.ownerId,row.operationId,verified);
    const old=proposal();await h.writer.create(old);await h.writer.reserve(old.ownerId,old.operationId,"live");
    await h.writer.finish(old.ownerId,old.operationId,{status:"OUTCOME_UNKNOWN",reason:"READBACK_UNVERIFIED",observedBudgetMinor:null});
    await h.writer.ensureSchema();await h.outbox.ensureSchema();
    expect(await h.writer.markLeaseAttempted(old.ownerId,old.operationId)).toBe(false);
    expect((await h.db.query(`SELECT operation_id FROM ${TABLE} ORDER BY operation_id`)).rows).toEqual([{operation_id:row.operationId}]);
    expect(await h.writer.get(old.ownerId,old.operationId)).toMatchObject({status:"OUTCOME_UNKNOWN"});
    expect((await h.writer.get(old.ownerId,old.operationId))?.leaseHandoff).toBeUndefined();
  });
  it("rolls back the financial finish if terminal queue persistence fails, then commits both together",async()=>{
    const h=setup();await h.writer.ensureSchema();const row=proposal();await h.writer.create(row);
    await h.writer.reserve(row.ownerId,row.operationId,"live");await h.writer.markLeaseAttempted(row.ownerId,row.operationId);
    h.failQueue();await expect(h.writer.finish(row.ownerId,row.operationId,verified)).rejects.toMatchObject({code:"BUDGET_LEDGER_UNAVAILABLE"});
    expect(await h.writer.get(row.ownerId,row.operationId)).toMatchObject({status:"PROCESSING",leaseHandoff:"INTENT",observedBudgetMinor:null});
    expect(await h.outbox.claim("punpan_020")).toBeNull();
    expect(await h.writer.finish(row.ownerId,row.operationId,verified)).toMatchObject({status:"APPLIED_VERIFIED",leaseHandoff:"PENDING"});
    expect(h.events.at(-1)).toBe("COMMIT");
    const claim=await h.outbox.claim("punpan_020",row.operationId);
    expect(claim).toMatchObject({operationId:row.operationId,revision:3,ownerId:row.ownerId,outcome:"APPLIED_VERIFIED",attempts:1});
    await h.outbox.acknowledge(claim!);
    expect(await h.writer.get(row.ownerId,row.operationId)).toMatchObject({status:"APPLIED_VERIFIED",leaseHandoff:"ACKED",observedBudgetMinor:150_000});
    await h.writer.finish(row.ownerId,row.operationId,{status:"NOT_SENT",reason:"STALE_FAILURE",observedBudgetMinor:null});
    expect(await h.outbox.claim("punpan_020")).toBeNull();
    expect(await h.writer.get(row.ownerId,row.operationId)).toMatchObject({status:"APPLIED_VERIFIED",leaseHandoff:"ACKED"});
  });
  it("isolates scopes and claims, recovers expired worker claims, and persists only bounded safe failure codes",async()=>{
    const h=setup(),other=createCreatorWebBudgetStore(h.database,"boomkan");await h.writer.ensureSchema();await other.ensureSchema();
    const row=proposal();await h.writer.create(row);await h.writer.reserve(row.ownerId,row.operationId,"live");
    await h.writer.markLeaseAttempted(row.ownerId,row.operationId);
    await h.writer.finish(row.ownerId,row.operationId,{status:"NOT_SENT",reason:"PREFLIGHT_BLOCKED",observedBudgetMinor:null});
    expect(await h.outbox.claim("boomkan",row.operationId)).toBeNull();
    const first=(await h.outbox.claim("punpan_020"))!;
    expect(await createCreatorBudgetHandoffStore(h.database).claim("punpan_020")).toBeNull();
    await h.outbox.acknowledge({...first,claimId:randomUUID()});
    expect((await h.writer.get(row.ownerId,row.operationId))?.leaseHandoff).toBe("PENDING");
    await h.db.query(`UPDATE ${TABLE} SET claimed_until=clock_timestamp()-interval '1 second' WHERE operation_id=$1`,[row.operationId]);
    const second=(await createCreatorBudgetHandoffStore(h.database).claim("punpan_020"))!;
    expect(second).toMatchObject({operationId:row.operationId,outcome:"NOT_SENT",attempts:2});expect(second.claimId).not.toBe(first.claimId);
    await h.outbox.acknowledge(first); // stale process cannot acknowledge the newer claim
    await h.outbox.retry(second,"secret connection string" as never);
    expect(await h.outbox.claim("punpan_020")).toBeNull(); // retry backoff is durable
    const saved=(await h.db.query(`SELECT phase,last_failure_code,attempts,claim_id FROM ${TABLE} WHERE operation_id=$1`,[row.operationId])).rows[0];
    expect(saved).toEqual({phase:"PENDING",last_failure_code:"CONTROL_HANDOFF_UNAVAILABLE",attempts:2,claim_id:null});
    await h.db.query(`UPDATE ${TABLE} SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE operation_id=$1`,[row.operationId]);
    const third=(await h.outbox.claim("punpan_020"))!;await h.outbox.acknowledge(third);
    expect(await h.writer.get(row.ownerId,row.operationId)).toMatchObject({status:"NOT_SENT",leaseHandoff:"ACKED"});
  });
  it("pins exact recovered Bubpa cancellation campaign/revision and never alters its financial quarantine rules",async()=>{
    const h=setup(),writer=createCreatorWebBudgetStore(h.database,"bubpa_shop189");await h.writer.ensureSchema();await writer.ensureSchema();
    const row=proposal();await writer.create(row);await writer.reserve(row.ownerId,row.operationId,"live");
    expect(await writer.markLeaseAttempted(row.ownerId,row.operationId,"1882251852447907")).toBe(false);
    expect(await writer.markLeaseAttempted(row.ownerId,row.operationId,row.campaignId)).toBe(true);
    await writer.finish(row.ownerId,row.operationId,{status:"NOT_SENT",reason:"BUDGET_LEASE_UNVERIFIED",observedBudgetMinor:null});
    const item=await h.outbox.claim("bubpa_shop189");
    expect(item).toMatchObject({clientId:"bubpa_shop189",campaignId:row.campaignId,revision:3,outcome:"NOT_SENT"});
    expect(await h.writer.get(row.ownerId,row.operationId)).toBeNull();
    expect((await h.db.query("SELECT quarantined_by_recovery_id FROM creator_web_budget_bubpa_shop189_operations WHERE operation_id=$1",[row.operationId])).rows[0])
      .toEqual({quarantined_by_recovery_id:null});
  });
});
