/**
 * `NodeShard` — a sharded, hibernatable Durable Object holding outbound WebSockets for a bucket
 * of local ADI nodes (`shard-0` .. `shard-(N-1)`).
 *
 * Uses Cloudflare's WebSocket Hibernation API (`this.ctx.acceptWebSocket(server, [nodeId])`) so
 * idle connected ADI nodes accrue **$0** wall-clock duration charges while remaining instantly
 * reachable when ChatGPT invokes `/mcp`.
 */
import { DurableObject } from "cloudflare:workers";
import type { Env, NodeRpcFrame, RouterRpcFrame } from "./types";

/** 50s RPC timeout — safely inside OpenAI's 60s hard MCP tool-call limit. */
const RPC_TIMEOUT_MS = 50_000;

/** How often a node pings: `HEARTBEAT_INTERVAL` in `crates/adi-mcp-server/src/bridge.rs`. */
const NODE_PING_INTERVAL_MS = 30_000;
/**
 * A node that has sent nothing for this long is not there. Its socket does not say so: a machine
 * that falls asleep or loses its network leaves it open.
 */
const NODE_SILENT_AFTER_MS = 3 * NODE_PING_INTERVAL_MS;

interface PendingRpc {
  nodeId: string;
  socket: WebSocket;
  resolve: (value: { status: number; body?: unknown }) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RpcForwardRequest {
  node_id: string;
  grant_id: string;
  scopes: string;
  body: unknown;
}

export interface NotifyPairRequest {
  node_id: string;
  grant_id: string;
  client: string;
  label: string;
  scopes: string;
}

const PING_FRAME = JSON.stringify({ type: "ping" });
const PONG_FRAME = JSON.stringify({ type: "pong" });

export class NodeShard extends DurableObject<Env> {
  private readonly pending = new Map<string, PendingRpc>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Respond to client heartbeat pings at the edge without waking a hibernated DO.
    if (
      typeof this.ctx.setWebSocketAutoResponse === "function" &&
      typeof WebSocketRequestResponsePair === "function"
    ) {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_FRAME, PONG_FRAME));
    }
  }

  private openSockets(nodeId: string): WebSocket[] {
    return this.ctx
      .getWebSockets(nodeId)
      .filter((ws) => ws.readyState === undefined || ws.readyState === WebSocket.OPEN);
  }

  private latestOpenSocket(nodeId: string): WebSocket | undefined {
    const open = this.openSockets(nodeId);
    return open[open.length - 1];
  }

  /** The open sockets that still have a node at the other end. Hangs up on the rest. */
  private liveSockets(nodeId: string): WebSocket[] {
    return this.openSockets(nodeId).filter((ws) => {
      if (!this.isSilent(ws)) return true;
      try {
        // A machine that has just woken up reads this and dials again. It would otherwise stay
        // offline until its next ping.
        ws.close(1000, "no ping from the node");
      } catch {
        // Ignore already-closed sockets.
      }
      return false;
    });
  }

  private isSilent(ws: WebSocket): boolean {
    const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws);
    // Nodes older than v1.63.0 never ping, so one that has yet to may be there all the same.
    if (!lastPing) return false;
    const lastFrame = (ws.deserializeAttachment() as number | null) ?? 0;
    return Date.now() - Math.max(lastPing.getTime(), lastFrame) > NODE_SILENT_AFTER_MS;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/internal/connect") {
      return this.handleConnect(request, url);
    }
    if (request.method !== "POST") {
      return new Response("method not allowed", { status: 405 });
    }
    if (url.pathname === "/internal/rpc") {
      return this.handleRpc(request);
    }
    if (url.pathname === "/internal/pair-notify") {
      return this.handlePairNotify(request);
    }
    if (url.pathname === "/internal/status") {
      const body = (await request.json()) as { node_id: string };
      const sockets = this.liveSockets(body.node_id);
      return Response.json({ online: sockets.length > 0, connections: sockets.length });
    }
    return new Response("not found", { status: 404 });
  }

  private handleConnect(request: Request, url: URL): Response {
    const nodeId = url.searchParams.get("node_id")?.trim();
    if (!nodeId) {
      return Response.json({ error: "missing node_id" }, { status: 400 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "expected websocket upgrade" }, { status: 426 });
    }

    // Close any stale socket for this node before accepting the replacement.
    for (const old of this.ctx.getWebSockets(nodeId)) {
      try {
        old.close(1000, "replaced by newer connection");
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    // Tag the socket with `nodeId` so hibernation preserves routing with zero in-memory maps.
    this.ctx.acceptWebSocket(server, [nodeId]);
    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleRpc(request: Request): Promise<Response> {
    const req = (await request.json()) as RpcForwardRequest;
    const socket = this.liveSockets(req.node_id).at(-1);
    if (!socket) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: extractRpcId(req.body),
          error: {
            code: -32001,
            message:
              "Your local ADI node is currently offline. Open ADI on that machine and try again.",
          },
        },
        { status: 503 },
      );
    }

    const rpcId = crypto.randomUUID();
    const frame: RouterRpcFrame = {
      type: "rpc_request",
      id: rpcId,
      grant_id: req.grant_id,
      scopes: req.scopes,
      body: req.body,
    };

    const replyPromise = new Promise<{ status: number; body?: unknown }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rpcId);
        reject(new Error("local ADI node did not respond within 50 seconds"));
      }, RPC_TIMEOUT_MS);
      this.pending.set(rpcId, { nodeId: req.node_id, socket, resolve, reject, timer });
    });

    try {
      socket.send(JSON.stringify(frame));
    } catch (err) {
      const entry = this.pending.get(rpcId);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(rpcId);
      }
      return Response.json(
        {
          jsonrpc: "2.0",
          id: extractRpcId(req.body),
          error: {
            code: -32001,
            message: `Failed to reach local ADI node: ${err instanceof Error ? err.message : String(err)}`,
          },
        },
        { status: 503 },
      );
    }

    try {
      const reply = await replyPromise;
      if (reply.body === undefined || reply.body === null) {
        return new Response(null, { status: reply.status });
      }
      return Response.json(reply.body, { status: reply.status });
    } catch (err) {
      return Response.json(
        {
          jsonrpc: "2.0",
          id: extractRpcId(req.body),
          error: {
            code: -32002,
            message: err instanceof Error ? err.message : "node RPC timed out",
          },
        },
        { status: 504 },
      );
    }
  }

  private async handlePairNotify(request: Request): Promise<Response> {
    const req = (await request.json()) as NotifyPairRequest;
    // A silent node is told as well: a machine that wakes up with its connection intact gets this.
    const socket = this.latestOpenSocket(req.node_id);
    if (!socket) {
      return Response.json({ delivered: false });
    }
    const frame: RouterRpcFrame = {
      type: "pair_confirmed",
      grant_id: req.grant_id,
      client: req.client,
      label: req.label,
      scopes: req.scopes,
    };
    try {
      socket.send(JSON.stringify(frame));
      return Response.json({ delivered: true });
    } catch {
      return Response.json({ delivered: false });
    }
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // For `isSilent`, in the attachment because that outlives hibernation. A ping that the runtime
    // answers does not get here. It keeps the time of the last one itself.
    ws.serializeAttachment(Date.now());
    if (typeof message !== "string") return;
    let parsed: NodeRpcFrame;
    try {
      parsed = JSON.parse(message) as NodeRpcFrame;
    } catch {
      return;
    }
    if (parsed.type === "ping") {
      try {
        ws.send(PONG_FRAME);
      } catch {
        // Ignore closed socket.
      }
      return;
    }
    if (parsed.type === "pong") return;
    if (parsed.type === "rpc_response") {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(parsed.id);
      pending.resolve({ status: parsed.status, body: parsed.body });
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.failSocketsPending(ws, "local ADI node disconnected");
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.failSocketsPending(ws, "local ADI node connection error");
  }

  private failSocketsPending(ws: WebSocket, reason: string): void {
    // Only fail RPCs dispatched on this exact WebSocket instance so closing a replaced socket
    // never aborts in-flight RPCs on the newer replacement socket.
    for (const [id, entry] of this.pending.entries()) {
      if (entry.socket !== ws) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(reason));
    }
  }
}

function extractRpcId(body: unknown): unknown {
  if (body && typeof body === "object" && "id" in body) {
    return (body as { id?: unknown }).id ?? null;
  }
  return null;
}
