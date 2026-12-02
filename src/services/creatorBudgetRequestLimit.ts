import { EXTRA_CREATOR_BUDGET_SCOPE_IDS } from "./creatorBudgetScope";

const WINDOW_MS = 60_000;
const PPAN = "punpan_020";
const autoScopes = new Map<string, string>([["/auto/status", PPAN],
  ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => [`/${id}/auto/status`, id] as const)]);
export const CREATOR_BUDGET_AUTO_STATUS_PATHS = [...autoScopes.keys()];
const capScopes = new Map<string, string>([["/status", PPAN], ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.flatMap(id =>
  [[`/${id}/status`, id], [`/cap/${id}`, id]] as const)]);
const operationScopes = new Map<string, string>([["/operations", PPAN],
  ...EXTRA_CREATOR_BUDGET_SCOPE_IDS.map(id => [`/${id}/operations`, id] as const)]);
const OPERATION_ID = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const supportScopes = new Map([["/auto/diagnostics", "diagnostics"], ["/line-health", "line-health"],
  ["/myushop4/recovery/status", "myu-recovery"]]);

type Lane = "autoSummary" | "autoDetail" | "cap" | "support" | "other" | "post";
// Three tabs × ten mounted accounts fit both lightweight lanes. Keep the more
// expensive provider-detail reads independently bounded across and within scopes.
const LIMITS: Record<Lane, { total: number; perScope?: number }> = {
  autoSummary: { total: 36, perScope: 4 },
  cap: { total: 36, perScope: 6 },
  autoDetail: { total: 20, perScope: 3 },
  support: { total: 16, perScope: 6 },
  other: { total: 12 },
  post: { total: 12 },
};
type Counters = { byLane: Partial<Record<Lane, number>>; byScope: Map<string, number> };

function classify(method: string, path: string, search: string): { lane: Lane; scope?: string } {
  if (method === "POST") return { lane: "post" };
  if (method !== "GET") return { lane: "other" };
  // The actual router is case-sensitive and strict. Only exact supported
  // spellings may use those lanes; do not decode, normalize or infer a scope.
  const auto = autoScopes.get(path);
  if (auto && search === "?view=summary") return { lane: "autoSummary", scope: auto };
  if (auto && (search === "" || search === "?view=detect-live")) return { lane: "autoDetail", scope: auto };
  if (search !== "") return { lane: "other" };
  const cap = capScopes.get(path);
  if (cap) return { lane: "cap", scope: cap };
  const support = supportScopes.get(path);
  if (support) return { lane: "support", scope: support };
  const separator = path.lastIndexOf("/");
  const operation = operationScopes.get(path.slice(0, separator));
  if (operation && OPERATION_ID.test(path.slice(separator + 1))) return { lane: "support", scope: `operation:${operation}` };
  return { lane: "other" };
}

/** Viewer quotas only; this helper never confers permission to a route. */
export function createCreatorBudgetRequestLimit() {
  const windows = new Map<number, Counters>();
  let windowStart = -Infinity;
  return (owner: number, viewers: ReadonlySet<number>, method: string, path: string, search: string, at: number): boolean => {
    if (!viewers.has(owner)) return false;
    if (at < windowStart || at - windowStart >= WINDOW_MS) { windows.clear(); windowStart = at; }
    for (const id of windows.keys()) if (!viewers.has(id)) windows.delete(id);
    const { lane, scope } = classify(method, path, search);
    const { total, perScope } = LIMITS[lane];
    const budget: Counters = windows.get(owner) ?? { byLane: {}, byScope: new Map() };
    const key = scope && perScope !== undefined ? `${lane}:${scope}` : null;
    const laneUsed = budget.byLane[lane] ?? 0, scopeUsed = key ? budget.byScope.get(key) ?? 0 : 0;
    if (laneUsed >= total || (perScope !== undefined && key && scopeUsed >= perScope)) return false;
    budget.byLane[lane] = laneUsed + 1;
    if (key) budget.byScope.set(key, scopeUsed + 1);
    windows.set(owner, budget);
    return true;
  };
}
