import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { StoreSummary } from "./store.service";

export const tiktokId = z.string().regex(/^[0-9]{1,24}$/);
const endpoint = "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-flat";
const version = "2026-07-28";

export async function checkShopReadiness(
  advertiserId: string,
  storeId: string,
  list: (advertiserId: string) => Promise<StoreSummary[]>,
) {
  try {
    const matching = (await list(advertiserId)).filter((s) => s.storeId === storeId);
    if (matching.length !== 1) return { status: "unverified_shop" as const };
    const shop = matching[0];
    if (shop.exclusiveAdvertiserId && shop.exclusiveAdvertiserId !== advertiserId) {
      return { status: "different_primary" as const };
    }
    if (!shop.isGmvMaxAvailable || (shop.storeStatus && shop.storeStatus !== "ACTIVE")) {
      return { status: "gmv_max_unavailable" as const };
    }
    if (shop.exclusiveAdvertiserId !== advertiserId || !tiktokId.safeParse(shop.storeAuthorizedBcId).success) {
      return { status: "unverified_binding" as const };
    }
    return { status: "verified_read" as const };
  } catch {
    // Provider auth is independent from this web session; do not return provider bodies or HTTP 401.
    return { status: "provider_unavailable" as const };
  }
}

const rpc = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.string(),
  result: z.object({
    tools: z.array(z.object({ name: z.string().min(1).max(128) })).max(2000),
    nextCursor: z.string().max(8192).optional(),
  }),
  error: z.undefined().optional(),
});

async function listResponse(response: Response, id: string) {
  if (!response.body) throw new Error("Missing MCP response");
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  const stream = response.body.getReader();
  const decode = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  try {
    if (type !== "application/json" && type !== "text/event-stream") throw new Error("Unexpected media type");
    for (;;) {
      const { value, done } = await stream.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > 4 * 1024 * 1024) throw new Error("MCP response too large");
      buffer += decode.decode(value, { stream: !done });
      if (type === "text/event-stream") {
        let boundary = /\r?\n\r?\n/.exec(buffer);
        while (boundary) {
          const event = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, "")).join("\n");
          if (data) {
            const eventBody = JSON.parse(data);
            if (eventBody?.id === id) return rpc.parse(eventBody).result;
          }
          boundary = /\r?\n\r?\n/.exec(buffer);
        }
      }
      if (done) break;
    }
    if (type !== "application/json") throw new Error("MCP result missing");
    const parsed = rpc.parse(JSON.parse(buffer));
    if (parsed.id !== id) throw new Error("MCP response ID mismatch");
    return parsed.result;
  } finally {
    void stream.cancel().catch(() => undefined);
    stream.releaseLock();
  }
}

/** Probe discovery only. Never call a tool, reuse a Marketing token or accept a URL from the caller. */
export async function checkMcpReadiness(token: string | undefined, fetcher = globalThis.fetch) {
  if (!token?.trim()) return { status: "not_configured" as const };
  const tools = new Set<string>();
  const cursors = new Set<string>();
  const signal = AbortSignal.timeout(9000);
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 8; page++) {
      const id = randomUUID();
      const response = await fetcher(endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: "Bearer " + token.trim(),
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": version,
          "mcp-method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id, method: "tools/list",
          params: {
            ...(cursor ? { cursor } : {}),
            _meta: {
              "io.modelcontextprotocol/protocolVersion": version,
              "io.modelcontextprotocol/clientInfo": { name: "whalebuddy-report", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status === 401 || response.status === 403 ? "mcp_access_denied" as const : "mcp_unavailable" as const };
      }
      const result = await listResponse(response, id);
      result.tools.forEach(({ name }) => tools.add(name));
      if (!result.nextCursor) {
        return {
          status: "discovered" as const,
          toolCount: tools.size,
          gmvMaxTools: [...tools].filter((name) => /^[-a-zA-Z0-9_.]+$/.test(name) && /gmv.?max/i.test(name)).sort().slice(0, 40),
        };
      }
      cursor = result.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    }
  } catch {
    // No token, provider error body or raw tool description is returned/logged.
  }
  return { status: "mcp_unavailable" as const };
}
