/**
 * Browser / Electron renderer Chord client host and auto-reconnecting
 * `/api/chord` WebSocket link.
 *
 * Guarantees:
 * - Passes `new WebSocket(url)` synchronously to `webSocketLink(ws)` BEFORE
 *   `open` so `binaryType = "arraybuffer"` and message handlers are attached
 *   before the server's initial `hello` frame arrives.
 * - Reconnects automatically with bounded exponential backoff (500ms -> 5s);
 *   Chord automatically re-holds every mounted `useHold()` reference on the
 *   new link and delta-syncs back to live with zero manual recovery code.
 */
import {
  createHost,
  webSocketLink,
  type Contract,
  type Host,
  type ParamsOf,
  type Reference,
  type WebSocketLike,
} from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { StudioPrincipal } from "../../shared/contracts";
import { reportError } from "./error-bus";
import { getGatewayBase, getGatewayToken, isCookieAuth } from "./gateway-auth";

export type ChordLinkStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

const CHORD_PATH = "/api/chord";
const INITIAL_RETRY_MS = 500;
const MAX_RETRY_MS = 5_000;

let hostInstance: Host<StudioPrincipal> | null = null;
let hostInitPromise: Promise<Host<StudioPrincipal>> | null = null;
let activeSocket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let retryDelayMs = INITIAL_RETRY_MS;
let linkStatus: ChordLinkStatus = "disconnected";
let started = false;

const statusListeners = new Set<(status: ChordLinkStatus) => void>();

function setLinkStatus(next: ChordLinkStatus): void {
  if (linkStatus === next) return;
  linkStatus = next;
  for (const listener of statusListeners) {
    try {
      listener(next);
    } catch {
      // ignore subscriber throw
    }
  }
}

export function getChordLinkStatus(): ChordLinkStatus {
  return linkStatus;
}

export function subscribeChordLinkStatus(listener: (status: ChordLinkStatus) => void): () => void {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

/** Build the `/api/chord` WebSocket URL matching `gateway-auth.ts`. */
export function buildChordWsUrl(): string {
  const base = getGatewayBase();
  let wsOrigin: string;
  if (base) {
    wsOrigin = base.replace(/^http/i, "ws").replace(/\/+$/, "");
  } else {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    wsOrigin = `${proto}//${window.location.host}`;
  }
  const url = `${wsOrigin}${CHORD_PATH}`;
  if (isCookieAuth()) return url;
  const token = getGatewayToken();
  if (!token) return url;
  return `${url}?token=${encodeURIComponent(token)}`;
}

function scheduleReconnect(host: Host<StudioPrincipal>): void {
  if (!started) return;
  if (reconnectTimer !== null) return;
  setLinkStatus("reconnecting");
  const delay = retryDelayMs;
  retryDelayMs = Math.min(Math.round(retryDelayMs * 1.7), MAX_RETRY_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    openSocket(host);
  }, delay);
}

function openSocket(host: Host<StudioPrincipal>): void {
  if (!started || typeof WebSocket === "undefined") return;
  if (activeSocket && (activeSocket.readyState === WebSocket.CONNECTING || activeSocket.readyState === WebSocket.OPEN)) {
    return;
  }

  const url = buildChordWsUrl();
  setLinkStatus(linkStatus === "disconnected" ? "connecting" : "reconnecting");

  const ws = new WebSocket(url);
  activeSocket = ws;

  // CRITICAL: Wrap synchronously before `open` so binaryType="arraybuffer" and
  // message listeners are registered before the server sends its `hello` frame.
  const link = webSocketLink(ws as unknown as WebSocketLike);
  try {
    host.connect(link, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
  } catch (err) {
    reportError("ChordClient", err);
    try {
      ws.close();
    } catch {
      // ignore close failure
    }
    activeSocket = null;
    scheduleReconnect(host);
    return;
  }

  ws.addEventListener("open", () => {
    if (activeSocket !== ws) return;
    retryDelayMs = INITIAL_RETRY_MS;
    setLinkStatus("connected");
  });

  const onDown = () => {
    if (activeSocket !== ws) return;
    activeSocket = null;
    scheduleReconnect(host);
  };
  ws.addEventListener("close", onDown);
  ws.addEventListener("error", onDown);
}

/**
 * Initialize (or return) the singleton browser Chord host and open the live
 * WebSocket link to `/api/chord`.
 */
export async function initChordClient(): Promise<Host<StudioPrincipal>> {
  if (hostInstance) {
    if (!started) {
      started = true;
      openSocket(hostInstance);
    }
    return hostInstance;
  }
  if (hostInitPromise) return hostInitPromise;

  hostInitPromise = (async () => {
    const host = createHost<StudioPrincipal>({
      onError: (err) => {
        if (err.kind === "link_closed") {
          console.warn("[ChordClient] link closed:", err.reason);
          return;
        }
        console.warn("[ChordClient] host error:", err);
      },
    });
    await host.load([], BACKGROUND_CONTEXT);
    hostInstance = host;
    started = true;
    openSocket(host);
    return host;
  })();

  return hostInitPromise;
}

/** Return the initialized singleton Chord host (throws if called before `initChordClient`). */
export function getChordHost(): Host<StudioPrincipal> {
  if (!hostInstance) {
    throw new Error("Chord client host is not initialized yet; call initChordClient() first.");
  }
  return hostInstance;
}

/** Force an immediate reconnect (e.g. after updating gateway token). */
export function reconnectChordClient(): void {
  if (!hostInstance) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  retryDelayMs = INITIAL_RETRY_MS;
  const prev = activeSocket;
  activeSocket = null;
  try {
    prev?.close();
  } catch {
    // ignore
  }
  started = true;
  openSocket(hostInstance);
}

/**
 * Acquire a remote Chord reference, execute `fn`, and release it cleanly.
 * Ideal for imperative actions (modals, one-shot RPCs, slash commands).
 */
export async function withChordRef<C extends Contract, R>(
  Type: C,
  params: ParamsOf<C>,
  fn: (ref: Reference<C>) => Promise<R>,
): Promise<R> {
  const host = await initChordClient();
  const ref = await host.get(Type, params, BACKGROUND_CONTEXT);
  try {
    return await fn(ref);
  } finally {
    ref.release();
  }
}
