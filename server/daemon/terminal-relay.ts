import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import { gatewayAuthHeaders } from "../universal/security";
import { sharedTerminalResult, sharedTerminalStatuses } from "../universal/pty";

// In daemon mode MCP lives in StudioCore but the interactive shells belong
// to each gateway. No output cache here: ask the owning process on demand.
const route = "/daemon/terminal-query";
type Query = { conversationId: number; resultId?: string };
type Lookup = (query: Query) => Promise<unknown>;
const gateways = new Set<Lookup>();

async function lookup({ conversationId, resultId }: Query) {
  return resultId ? sharedTerminalResult(conversationId, resultId) : sharedTerminalStatuses(conversationId);
}

export async function querySessionTerminals(query: Query) {
  if (!gateways.size) return lookup(query);
  const replies = await Promise.all(Array.from(gateways, (request) => request(query)));
  if (query.resultId) return replies.find((r) => r != null && !Array.isArray(r)) ?? null;
  return replies.flatMap((r) => Array.isArray(r) ? r as unknown[] : []);
}

export async function attachTerminalRelay(server: Server) {
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (req.url !== route) return;
    const check = gatewayAuthHeaders(new Request("http://127.0.0.1" + route, {
      headers: { host: req.headers.host ?? "", authorization: req.headers.authorization ?? "" },
    }));
    if (req.headers.origin || !check.ok) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const pending = new Map<string, (reply: unknown) => void>();
      const request: Lookup = (query) => new Promise((resolve) => {
        if (ws.readyState !== ws.OPEN || pending.size >= 32) return resolve(null);
        const key = randomUUID();
        const timer = setTimeout(() => finish(null), 2000);
        function finish(reply: unknown) {
          clearTimeout(timer);
          pending.delete(key);
          resolve(reply);
        }
        pending.set(key, finish);
        ws.send(JSON.stringify({ key, ...query }));
      });
      gateways.add(request);
      ws.on("message", (raw) => {
        try {
          const { key, reply } = JSON.parse(raw.toString());
          pending.get(key)?.(reply);
        } catch { ws.terminate(); }
      });
      ws.on("error", () => ws.terminate());
      ws.on("close", () => {
        gateways.delete(request);
        for (const finish of pending.values()) finish(null);
      });
    });
  };
  server.on("upgrade", upgrade);
  return () => {
    server.off("upgrade", upgrade);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  };
}

export async function connectTerminalRelay(daemonWsUrl: string, token: string) {
  const { WebSocket: Client } = await import("ws");
  let socket: WebSocket;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function connect() {
    const ws = new Client(new URL(route, daemonWsUrl), {
      headers: { Authorization: "Bearer " + token },
      handshakeTimeout: 3000,
      maxPayload: 1024,
    });
    socket = ws;
    ws.on("message", async (raw) => {
      try {
        const { key, conversationId, resultId } = JSON.parse(raw.toString());
        if (typeof key !== "string" || !Number.isSafeInteger(conversationId)
          || (resultId !== undefined && typeof resultId !== "string")) return;
        const reply = await lookup({ conversationId, resultId });
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ key, reply }));
      } catch { ws.terminate(); }
    });
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      if (!stopped) retry = setTimeout(connect, 3000);
    });
  }
  connect();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket.terminate();
  };
}
