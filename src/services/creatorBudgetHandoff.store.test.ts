import { afterEach,describe,expect,it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { createCreatorWebBudgetStore } from "./creatorWebBudget.store";
import { createCreatorBudgetHandoffStore,CREATOR_BUDGET_HANDOFF_TABLE as TABLE } from "./creatorBudgetHandoff.store";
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
