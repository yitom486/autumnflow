/**
 * Transparent binary WebSocket proxy for `/api/chord` when the HTTP gateway is
 * attached to an out-of-process persistent `StudioCore` daemon.
 *
 * Keeps browser / Electron clients speaking the exact same `/api/chord` URL and
 * auth contract, while all Durable documents, Chord facets, and running ACP
 * agent turns live uninterrupted in the detached daemon process.
 */
import type * as http from "node:http";
import type { Socket } from "node:net";
import { connectTerminalRelay } from "../daemon/terminal-relay";
import { gatewayAuthHeaders } from "../universal/security";
import { CHORD_WS_PATH, type BunServerWebSocketLike } from "./ws-bridge";

const MAX_CHORD_WS_PAYLOAD = 16 * 1024 * 1024;

function buildUpstreamUrl(targetWsUrl: string, token: string): string {
  const url = new URL(targetWsUrl);
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data.map((chunk) => Buffer.from(chunk)));
  }
  return null;
}

/**
 * Attach `/api/chord` WebSocket proxy on a Node `http.Server` (`server/node.ts`,
 * `desktop/host.ts`), piping binary Chord frames to the detached daemon.
 */
export async function attachNodeChordProxy(
  server: http.Server,
  targetWsUrl: string,
  token: string,
): Promise<() => void> {
  const { WebSocketServer, WebSocket: WsClient } = await import("ws");
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CHORD_WS_PAYLOAD,
  });

  const stopRelay = await connectTerminalRelay(targetWsUrl, token);
  const activePairs = new Set<{ close: () => void }>();

  const onUpgrade = (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url || "", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== CHORD_WS_PATH) return;

    const authReq = new Request(url.toString(), {
      headers: {
        ...(req.headers.host ? { host: String(req.headers.host) } : {}),
        ...(req.headers.origin ? { origin: String(req.headers.origin) } : {}),
        ...(req.headers.authorization ? { authorization: String(req.headers.authorization) } : {}),
        ...(req.headers.cookie ? { cookie: String(req.headers.cookie) } : {}),
      },
    });
    const check = gatewayAuthHeaders(authReq, { allowQueryToken: true });
    if (!check.ok) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const upstream = new WsClient(buildUpstreamUrl(targetWsUrl, token), {
        maxPayload: MAX_CHORD_WS_PAYLOAD,
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });

      const pendingToUpstream: Array<{ payload: Uint8Array; isBinary: boolean }> = [];
      let closed = false;

      const closeBoth = (code = 1001, reason = "gateway proxy closed") => {
        if (closed) return;
        closed = true;
        activePairs.delete(pair);
        try {
          if (clientWs.readyState === WsClient.OPEN || clientWs.readyState === WsClient.CONNECTING) {
            clientWs.close(code, reason);
          }
        } catch {
          // ignore
        }
        try {
          if (upstream.readyState === WsClient.OPEN || upstream.readyState === WsClient.CONNECTING) {
            upstream.close(code, reason);
          }
        } catch {
          // ignore
        }
      };

      const pair = { close: () => closeBoth(1001, "gateway shutdown") };
      activePairs.add(pair);

      clientWs.on("message", (raw, isBinary) => {
        if (closed) return;
        const bytes = toUint8Array(raw);
        if (!bytes) return;
        if (upstream.readyState === WsClient.OPEN) {
          upstream.send(bytes, { binary: isBinary });
        } else if (upstream.readyState === WsClient.CONNECTING) {
          pendingToUpstream.push({ payload: bytes, isBinary });
        }
      });

      upstream.on("open", () => {
        if (closed) return;
        for (const item of pendingToUpstream.splice(0)) {
          if (upstream.readyState === WsClient.OPEN) {
            upstream.send(item.payload, { binary: item.isBinary });
          }
        }
      });

      upstream.on("message", (raw, isBinary) => {
        if (closed || clientWs.readyState !== WsClient.OPEN) return;
        const bytes = toUint8Array(raw);
        if (!bytes) return;
        clientWs.send(bytes, { binary: isBinary });
      });

      clientWs.on("close", () => closeBoth(1000, "client closed"));
      clientWs.on("error", () => closeBoth(1011, "client error"));
      upstream.on("close", () => closeBoth(1012, "daemon closed"));
      upstream.on("error", () => closeBoth(1011, "daemon unreachable"));
    });
  };

  server.on("upgrade", onUpgrade);
  return () => {
    stopRelay();
    server.off("upgrade", onUpgrade);
    for (const pair of [...activePairs]) {
      pair.close();
    }
    wss.close();
  };
}

export interface BunChordProxyWebSocketData {
  kind: "chord-proxy";
  upstream?: WebSocket;
  pending?: Uint8Array[];
  closed?: boolean;
}

/**
 * Helper for `server/index.ts` (`Bun.serve`): proxies `/api/chord` WebSocket
 * connections directly to the detached `StudioCore` daemon.
 */
export function createBunChordProxyHandlers(targetWsUrl: string, token: string) {
  const upstreamUrl = buildUpstreamUrl(targetWsUrl, token);
  const openSockets = new Set<BunServerWebSocketLike>();

  return {
    tryUpgrade(
      req: Request,
      server: { upgrade: (req: Request, options?: { data?: BunChordProxyWebSocketData }) => boolean },
    ): Response | undefined {
      const url = new URL(req.url);
      if (url.pathname !== CHORD_WS_PATH) return undefined;

      const check = gatewayAuthHeaders(req, { allowQueryToken: true });
      if (!check.ok) {
        return new Response("Unauthorized", { status: 401 });
      }
      const upgraded = server.upgrade(req, { data: { kind: "chord-proxy" } });
      if (!upgraded) {
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return undefined;
    },

    closeAll(): void {
      for (const ws of [...openSockets]) {
        const data = ws.data as BunChordProxyWebSocketData | undefined;
        if (data) data.closed = true;
        try {
          data?.upstream?.close();
        } catch {
          // ignore
        }
        try {
          ws.close(1001, "gateway shutdown");
        } catch {
          // ignore
        }
      }
      openSockets.clear();
    },

    websocket: {
      maxPayloadLength: MAX_CHORD_WS_PAYLOAD,
      open(ws: BunServerWebSocketLike) {
        const data = ws.data as BunChordProxyWebSocketData | undefined;
        if (data?.kind !== "chord-proxy") return;
        openSockets.add(ws);
        data.pending = [];
        data.closed = false;

        const upstream = new WebSocket(upstreamUrl);
        upstream.binaryType = "arraybuffer";
        data.upstream = upstream;

        upstream.addEventListener("open", () => {
          if (data.closed) return;
          for (const frame of (data.pending ?? []).splice(0)) {
            if (upstream.readyState === WebSocket.OPEN) {
              upstream.send(frame);
            }
          }
        });

        upstream.addEventListener("message", (event) => {
          if (data.closed) return;
          const bytes = toUint8Array(event.data);
          if (bytes) ws.send(bytes);
        });

        const onUpstreamDown = () => {
          if (data.closed) return;
          data.closed = true;
          openSockets.delete(ws);
          try {
            ws.close(1012, "daemon disconnected");
          } catch {
            // ignore
          }
        };
        upstream.addEventListener("close", onUpstreamDown);
        upstream.addEventListener("error", onUpstreamDown);
      },

      message(ws: BunServerWebSocketLike, message: string | Buffer | Uint8Array) {
        const data = ws.data as BunChordProxyWebSocketData | undefined;
        if (!data || data.kind !== "chord-proxy" || data.closed) return;
        const bytes = toUint8Array(message);
        if (!bytes) return;
        const upstream = data.upstream;
        if (!upstream) return;
        if (upstream.readyState === WebSocket.OPEN) {
          upstream.send(bytes);
        } else if (upstream.readyState === WebSocket.CONNECTING) {
          data.pending?.push(bytes);
        }
      },

      close(ws: BunServerWebSocketLike) {
        const data = ws.data as BunChordProxyWebSocketData | undefined;
        if (!data || data.kind !== "chord-proxy") return;
        data.closed = true;
        openSockets.delete(ws);
        try {
          data.upstream?.close();
        } catch {
          // ignore
        }
      },
    },
  };
}
