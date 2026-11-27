import { describe,expect,it,vi } from "vitest";
import { createCreatorBudgetHandoffService } from "./creatorBudgetHandoff.service";
import type { CreatorBudgetHandoff,createCreatorBudgetHandoffStore } from "./creatorBudgetHandoff.store";
import type { WebBudgetAdapters,WebBudgetOutcome } from "./creatorWebBudget.service";

const ID="41408c54-e52a-4c37-91df-47f2823c4815",CAMPAIGN="1882251852447906";
function fixture(outcome:WebBudgetOutcome="APPLIED_VERIFIED") {
  let pending=true,claimed=false;
  const item:CreatorBudgetHandoff={clientId:"bubpa_shop189",operationId:ID,ownerId:4,revision:9,
    campaignId:CAMPAIGN,outcome,claimId:"aca98243-cf2e-42be-8a19-af67cd46344f",attempts:1};
  const store:ReturnType<typeof createCreatorBudgetHandoffStore>={
    ensureSchema:vi.fn(async()=>{}),
    claim:vi.fn(async(client,id)=>{
      if(!pending||claimed||client!==item.clientId||(id&&id!==item.operationId))return null;
      claimed=true; return {...item};
    }),
    acknowledge:vi.fn(async()=>{pending=false;claimed=false;}),
    retry:vi.fn(async()=>{claimed=false;}),
  };
  const adapters={finishLease:vi.fn<WebBudgetAdapters["finishLease"]>(async()=>{}),
    cancelNotSent:vi.fn<NonNullable<WebBudgetAdapters["cancelNotSent"]>>(async()=>{})};
  const make=()=>createCreatorBudgetHandoffService({clientId:"bubpa_shop189",store,adapters});
  return {item,store,adapters,make,pending:()=>pending,service:make()};
}
describe("durable terminal handoff worker",()=>{
  it("retries a verified manual result after restart without any Auto session or write mode",async()=>{
    const h=fixture();
    h.adapters.finishLease.mockRejectedValueOnce(new Error("secret token and raw response must not be retained"));
    await h.service.deliver(ID);
    expect(h.store.retry).toHaveBeenCalledWith(h.item,"CONTROL_HANDOFF_UNAVAILABLE");
    expect(h.pending()).toBe(true);
    await h.make().tick();
    expect(h.adapters.finishLease.mock.calls).toEqual([[ID,"APPLIED_VERIFIED"],[ID,"APPLIED_VERIFIED"]]);
    expect(h.store.acknowledge).toHaveBeenCalledTimes(1);
    expect(h.pending()).toBe(false);
    expect(JSON.stringify(vi.mocked(h.store.retry).mock.calls)).not.toContain("secret token");
    expect(h.adapters.cancelNotSent).not.toHaveBeenCalled();
  });
  it("uses tombstone cancellation, never blind finish/404 success, after a lost acquisition response",async()=>{
    const h=fixture("NOT_SENT");
    h.adapters.cancelNotSent.mockRejectedValueOnce(new Error("remote 409 or lost response"));
    await h.service.tick();
    expect(h.pending()).toBe(true);expect(h.store.acknowledge).not.toHaveBeenCalled();
    await h.make().tick();
    expect(h.adapters.cancelNotSent.mock.calls).toEqual([[ID,9,CAMPAIGN],[ID,9,CAMPAIGN]]);
    expect(h.adapters.finishLease).not.toHaveBeenCalled();
    expect(h.pending()).toBe(false);
  });
  it("retains a pending cancellation if the cancellation protocol is unavailable",async()=>{
    const h=fixture("NOT_SENT");
    const service=createCreatorBudgetHandoffService({clientId:"bubpa_shop189",store:h.store,
      adapters:{finishLease:h.adapters.finishLease}});
    await service.tick();
    expect(h.store.retry).toHaveBeenCalledWith(h.item,"CONTROL_HANDOFF_UNCONFIGURED");
    expect(h.adapters.finishLease).not.toHaveBeenCalled();expect(h.pending()).toBe(true);
  });
  it.each(["OUTCOME_UNKNOWN","PROVIDER_REJECTED"] as const)("repeats only the exact %s terminal handoff",async outcome=>{
    const h=fixture(outcome);await h.service.tick();await h.service.tick();
    expect(h.adapters.finishLease.mock.calls).toEqual([[ID,outcome]]);
    expect(h.adapters.cancelNotSent).not.toHaveBeenCalled();
  });
  it("does not overlap deliveries or lose the busy guard during an unfinished request",async()=>{
    const h=fixture();let release!:()=>void;
    h.adapters.finishLease.mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
    const first=h.service.tick();await Promise.resolve();await Promise.resolve();
    await h.service.tick();await h.service.deliver(ID);
    expect(h.store.claim).toHaveBeenCalledTimes(1);expect(h.adapters.finishLease).toHaveBeenCalledTimes(1);
    release();await first;expect(h.pending()).toBe(false);
  });
  it("retries an acknowledgement commit ambiguity with the same idempotent terminal call",async()=>{
    const h=fixture();vi.mocked(h.store.acknowledge).mockRejectedValueOnce(new Error("commit response lost"));
    await h.service.tick();expect(h.pending()).toBe(true);
    await h.service.tick();expect(h.adapters.finishLease.mock.calls).toEqual([[ID,"APPLIED_VERIFIED"],[ID,"APPLIED_VERIFIED"]]);
    expect(h.pending()).toBe(false);
  });
  it("never sends a mismatched scoped claim and safely resets after a store failure",async()=>{
    const h=fixture();vi.mocked(h.store.claim).mockRejectedValueOnce(new Error("HANDOFF_STORE_UNAVAILABLE"));
    await expect(h.service.tick()).rejects.toThrow("HANDOFF_STORE_UNAVAILABLE");
    vi.mocked(h.store.claim).mockResolvedValueOnce({...h.item,clientId:"boomkan"});
    await h.service.tick();expect(h.adapters.finishLease).not.toHaveBeenCalled();
    expect(h.store.retry).toHaveBeenCalledWith(expect.objectContaining({clientId:"boomkan"}),"CONTROL_HANDOFF_UNAVAILABLE");
    await h.service.tick();expect(h.adapters.finishLease).toHaveBeenCalledOnce();
  });
});
