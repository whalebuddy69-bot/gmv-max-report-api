const WINDOW_MS = 60_000;
const MAX_VIEWERS = 100;
const SCOPE = /^[a-z][a-z0-9_-]{1,39}$/;
type Lane = "overview" | "campaigns" | "performance" | "discovery" | "other";
const LIMIT: Record<Lane, number> = {
  overview: 8,
  // Enough for 10 managed + 12 monitored Creators to load and refresh independently.
  campaigns: 66,
  performance: 66,
  discovery: 18,
  other: 12,
};
const PER_SCOPE = 4;
type Counts = { lanes: Partial<Record<Lane, number>>; scopes: Map<string, number> };

function requestLane(method: string, path: string): { lane: Lane; scope?: string } {
  if (method !== "GET") return { lane: "other" };
  let canonical: string;
  try {
    // Express matches static segments case-insensitively and decodes route
    // parameters. Count equivalent spellings in the same budget when safe.
    canonical = path.replace(/\/$/, "").split("/").map(segment => {
      const decoded = decodeURIComponent(segment);
      if (decoded.includes("/")) throw new Error("Unexpected path segment");
      return decoded;
    }).join("/");
  } catch { return { lane: "other" }; }
  const normalized = canonical.toLowerCase();
  if (normalized === "/overview") return { lane: "overview" };
  if (normalized === "/live-discovery") return { lane: "discovery" };
  if (normalized === "/performance") return { lane: "performance", scope: "punpan_020" };
  const [, family, scope] = normalized.split("/");
  if ((family === "campaigns" || family === "performance") && scope && SCOPE.test(scope) &&
      normalized === `/${family}/${scope}`) return { lane: family, scope };
  return { lane: "other" };
}

/** Keep reads, discovery and enrollment from exhausting each other's viewer budget. */
export function createAutomationReadLimit() {
  let start = -Infinity;
  const counters = new Map<number, Counts>();
  return function attempt(viewer: number, allowed: ReadonlySet<number>, method: string, path: string, at: number) {
    if (at < start || at - start >= WINDOW_MS) {
      start = at;
      counters.clear();
    }
    if (counters.size >= MAX_VIEWERS) for (const id of counters.keys()) if (!allowed.has(id)) counters.delete(id);
    const { lane, scope } = requestLane(method, path);
    const counts = counters.get(viewer) ?? { lanes: {}, scopes: new Map<string, number>() };
    const used = counts.lanes[lane] ?? 0, key = scope ? `${lane}:${scope}` : null;
    const usedInScope = key === null ? 0 : counts.scopes.get(key) ?? 0;
    if (used >= LIMIT[lane] || (key !== null && usedInScope >= PER_SCOPE)) return false;
    counts.lanes[lane] = used + 1;
    if (key !== null) counts.scopes.set(key, usedInScope + 1);
    counters.set(viewer, counts);
    return true;
  };
}
