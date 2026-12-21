export interface Env {
  ROUTER_SECRET: string;
  ROUTER_URL?: string;
  LOCAL_APP_URL?: string;
  SHARD_COUNT?: string;
  OPENAI_APPS_CHALLENGE?: string;
  DEMO_REVIEW_USER?: string;
  DEMO_REVIEW_PASS?: string;
  DEMO_REVIEW_NODE_ID?: string;
  DEMO_REVIEW_GRANT_ID?: string;
  NODE_SHARD: DurableObjectNamespace;
  MCP_STATE: D1Database;
}

export interface AccessTokenClaims {
  iss: string;
  sub: string; // node_id
  aud: string; // canonical resource URL (e.g. https://mcp.withadi.dev/mcp)
  grant_id: string;
  client_id: string;
  scope: string;
  iat: number;
  exp: number;
}

export interface NodeTokenClaims {
  typ: "node";
  node_id: string;
  iat: number;
  exp?: number;
}

export type RouterRpcFrame =
  | {
      type: "rpc_request";
      id: string;
      grant_id: string;
      scopes: string;
      body: unknown;
    }
  | {
      type: "pair_confirmed";
      grant_id: string;
      client: string;
      label: string;
      scopes: string;
    }
  | { type: "ping" }
  | { type: "pong" };

export type NodeRpcFrame =
  | {
      type: "rpc_response";
      id: string;
      status: number;
      body?: unknown;
    }
  | { type: "ping" }
  | { type: "pong" };

/**
 * Deterministic FNV-1a shard assignment so multiple local ADI nodes share a bounded pool of
 * hibernatable Durable Objects (capping wall-clock duration costs even at 1M+ users).
 */
export function shardNameForNode(nodeId: string, shardCountRaw?: string): string {
  const parsed = Number.parseInt(shardCountRaw ?? "64", 10);
  const shardCount = Number.isFinite(parsed) && parsed > 0 ? parsed : 64;
  let hash = 2166136261;
  for (let i = 0; i < nodeId.length; i++) {
    hash ^= nodeId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % shardCount;
  return `shard-${idx}`;
}

export function canonicalRouterUrl(env: Env, request: Request): string {
  const configured = env.ROUTER_URL?.trim().replace(/\/+$/, "");
  if (configured) return configured;
  return new URL(request.url).origin;
}

export function canonicalResourceUrl(env: Env, request: Request): string {
  return `${canonicalRouterUrl(env, request)}/mcp`;
}
