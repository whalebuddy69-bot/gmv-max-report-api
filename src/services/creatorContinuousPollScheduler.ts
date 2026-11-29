const POLL_INTERVAL_MS = 60_000;
const SCOPE_OFFSET_MS = 2_000;

/** Timing only: eligibility and each service's existing in-flight guard remain in the service. */
export function createCreatorContinuousPollScheduler({ tasks, beforeMinute }: {
  tasks: readonly (() => Promise<unknown>)[];
  beforeMinute: () => void;
}) {
  if (tasks.length > 10) throw new Error("CONTINUOUS_POLL_SCOPE_LIMIT");
  let timer: ReturnType<typeof setInterval> | undefined, closed = false;
  const pending = new Set<ReturnType<typeof setTimeout>>();
  function invoke(task: () => Promise<unknown>) {
    if (closed) return;
    try { void task().catch(() => undefined); } catch { /* A single scope must not suppress the other checks. */ }
  }
  return {
    start() {
      if (timer || closed) return;
      timer = setInterval(() => {
        if (closed) return;
        // Preserve the existing legacy one-shot dispatch order before continuous checks.
        try { beforeMinute(); } catch { /* Continuous checks remain independently guarded. */ }
        tasks.forEach((task, index) => {
          if (closed) return;
          if (index === 0) { invoke(task); return; }
          const timeout = setTimeout(() => { pending.delete(timeout); invoke(task); }, index * SCOPE_OFFSET_MS).unref();
          pending.add(timeout);
        });
      }, POLL_INTERVAL_MS).unref();
    },
    close() {
      closed = true;
      if (timer) clearInterval(timer);
      for (const timeout of pending) clearTimeout(timeout);
      pending.clear();
    },
  };
}
