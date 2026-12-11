/**
 * WebSocket transport bridge for Chord links over `/api/chord`.
 *
 * Supports BOTH:
 * 1. Node.js / Electron host (`server/node.ts`, `desktop/host.ts`) via `ws`'s `WebSocketServer`
 * 2. Bun server (`server/index.ts`) via `Bun.serve({ websocket })` adapter implementing `WebSocketLike`
 *
 * Every incoming upgrade passes `gatewayAuthHeaders(req, { allowQueryToken: true })`
 * (accepting `Authorization: Bearer`, HttpOnly desktop cookie, or `?token=`).
 */
import type * as http from "node:http";
import type { Socket } from "node:net";
import { webSocketLink, type WebSocketLike } from "@earendil-works/chord";
import { gatewayAuthHeaders } from "../universal/security";
import type { StudioChordHost } from "./host";

export const CHORD_WS_PATH = "/api/chord";

const MAX_CHORD_WS_PAYLOAD = 16 * 1024 * 1024; // 16 MiB matching Chord untrusted link limits

/**
 * Attach `/api/chord` WebSocket upgrade handling to a Node `http.Server`
 * (coexists cleanly with `/api/universal/pty` upgrades).
 */
export async function attachNodeChordWebSocket(
  server: http.Server,
  chordHost: StudioChordHost,
): Promise<() => void> {
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_CHORD_WS_PAYLOAD,
  });

  const onUpgrade = (
    req: http.IncomingMessage,
    socket: Socket,
    head: Buffer,
  ) => {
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

    wss.handleUpgrade(req, socket, head, (ws) => {
      chordHost.acceptLink(webSocketLink(ws as unknown as WebSocketLike));
    });
  };

  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    for (const client of wss.clients) {
      try {
        client.close();
      } catch {
        // ignore close failure
      }
    }
    wss.close();
  };
}

/**
 * Minimal subset of Bun's `ServerWebSocket` needed to adapt it to Chord's `WebSocketLike`.
 */
export interface BunServerWebSocketLike {
  readonly readyState: number;
  send(data: Uint8Array | ArrayBuffer | string): number | void;
  close(code?: number, reason?: string): void;
  data?: unknown;
}

class BunChordSocketAdapter implements WebSocketLike {
  binaryType = "arraybuffer";
  private readonly ws: BunServerWebSocketLike;
  private readonly listeners = {
    open: new Set<() => void>(),
    close: new Set<() => void>(),
    error: new Set<() => void>(),
    message: new Set<(event: { readonly data: unknown }) => void>(),
  };

  constructor(ws: BunServerWebSocketLike) {
    this.ws = ws;
  }

  get readyState(): number {
    return this.ws.readyState;
  }

  send(data: Uint8Array<ArrayBuffer>): void {
    this.ws.send(data);
  }

  close(): void {
    this.ws.close();
  }

  addEventListener(type: "open" | "close" | "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (() => void) | ((event: { readonly data: unknown }) => void),
  ): void {
    if (type === "message") {
      this.listeners.message.add(listener as (event: { readonly data: unknown }) => void);
    } else {
      this.listeners[type].add(listener as () => void);
    }
  }

  removeEventListener(type: "open" | "close" | "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(
    type: "open" | "close" | "error" | "message",
    listener: (() => void) | ((event: { readonly data: unknown }) => void),
  ): void {
    if (type === "message") {
      this.listeners.message.delete(listener as (event: { readonly data: unknown }) => void);
    } else {
      this.listeners[type].delete(listener as () => void);
    }
  }

  emitOpen(): void {
    for (const fn of [...this.listeners.open]) fn();
  }

  emitMessage(raw: string | Buffer | Uint8Array | ArrayBuffer): void {
    let data: unknown = raw;
    if (raw instanceof Uint8Array) {
      // Convert Buffer / Uint8Array view into a clean standalone ArrayBuffer for Chord's webSocketLink.
      data = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
    }
    for (const fn of [...this.listeners.message]) fn({ data });
  }

  emitClose(): void {
    for (const fn of [...this.listeners.close]) fn();
  }
}

export interface BunChordWebSocketData {
  kind: "chord";
  adapter?: BunChordSocketAdapter;
}

/**
 * Helper for `server/index.ts` (`Bun.serve`): validates auth on `/api/chord`
 * upgrades and bridges Bun's `websocket` callbacks into `StudioChordHost`.
 */
export function createBunChordWebSocketHandlers(chordHost: StudioChordHost) {
  return {
    tryUpgrade(
      req: Request,
      server: { upgrade: (req: Request, options?: { data?: BunChordWebSocketData }) => boolean },
    ): Response | undefined {
      const url = new URL(req.url);
      if (url.pathname !== CHORD_WS_PATH) return undefined;

      const check = gatewayAuthHeaders(req, { allowQueryToken: true });
      if (!check.ok) {
        return new Response("Unauthorized", { status: 401 });
      }
      const upgraded = server.upgrade(req, { data: { kind: "chord" } });
      if (!upgraded) {
        return new Response("WebSocket upgrade failed", { status: 400 });
      }
      return undefined;
    },

    websocket: {
      maxPayloadLength: MAX_CHORD_WS_PAYLOAD,
      open(ws: BunServerWebSocketLike) {
        const data = ws.data as BunChordWebSocketData | undefined;
        if (data?.kind !== "chord") return;
        const adapter = new BunChordSocketAdapter(ws);
        data.adapter = adapter;
        chordHost.acceptLink(webSocketLink(adapter));
      },
      message(ws: BunServerWebSocketLike, message: string | Buffer | Uint8Array) {
        const data = ws.data as BunChordWebSocketData | undefined;
        data?.adapter?.emitMessage(message);
      },
      close(ws: BunServerWebSocketLike) {
        const data = ws.data as BunChordWebSocketData | undefined;
        data?.adapter?.emitClose();
      },
    },
  };
}
