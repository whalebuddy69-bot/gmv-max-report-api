import type { CreatorBudgetScope } from "./creatorBudgetScope";
import type { createCreatorBudgetHandoffStore } from "./creatorBudgetHandoff.store";
import type { WebBudgetAdapters } from "./creatorWebBudget.service";

export function createCreatorBudgetHandoffService({ clientId, store, adapters }: {
  clientId: CreatorBudgetScope; store: ReturnType<typeof createCreatorBudgetHandoffStore>;
  adapters: Pick<WebBudgetAdapters,"finishLease" | "cancelNotSent">;
}) {
  let busy = false;
  async function deliver(operationId?: string) {
    if (busy) return;
    busy = true;
    try {
      const item = await store.claim(clientId, operationId);
      if (!item) return;
      try {
        if (item.clientId !== clientId) throw new Error("HANDOFF_SCOPE_MISMATCH");
        if (item.outcome === "NOT_SENT") {
          if (!adapters.cancelNotSent) {
            await store.retry(item,"CONTROL_HANDOFF_UNCONFIGURED"); return;
          }
          // A durable cancellation tombstone protects against a delayed/lost acquire.
          await adapters.cancelNotSent(item.operationId,item.revision,item.campaignId);
        } else await adapters.finishLease(item.operationId,item.outcome);
        await store.acknowledge(item);
      } catch {
        await store.retry(item,"CONTROL_HANDOFF_UNAVAILABLE");
      }
    } finally { busy = false; }
  }
  return { deliver, tick: () => deliver() };
}
