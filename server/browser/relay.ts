/**
 * Authenticated loopback WebSocket relay between Studio MCP (`browser_*` tools)
 * and the Electron desktop process owning native `WebContentsView` + CDP.
 *
 * Follows the same security boundary as `server/daemon/terminal-relay.ts`:
 * loopback only, `Authorization: Bearer <gatewayToken>`, and strict rejection
 * of browser `Origin` headers.
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import { gatewayAuthHeaders } from "../universal/security";
import type { BrowserCommand, BrowserCommandResult } from "../../shared/browser-types";

export const BROWSER_BRIDGE_ROUTE = "/browser-bridge";

export type BrowserCommandExecutor = (command: BrowserCommand) => Promise<BrowserCommandResult>;

interface PendingRequest {
  resolve: (result: BrowserCommandResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let localExecutor: BrowserCommandExecutor | null = null;
const remoteExecutors = new Set<BrowserCommandExecutor>();

/** Register an in-process executor (primarily for tests or embedded hosts). */
export function setLocalBrowserExecutor(executor: BrowserCommandExecutor | null): void {
  localExecutor = executor;
}

export function isBrowserBridgeConnected(): boolean {
  return localExecutor !== null || remoteExecutors.size > 0;
}

export async function dispatchBrowserCommand(command: BrowserCommand): Promise<BrowserCommandResult> {
  if (localExecutor) {
    return localExecutor(command);
  }
  // Prefer the most recently connected desktop shell.
  const executors = Array.from(remoteExecutors);
  const active = executors[executors.length - 1];
  if (!active) {
    throw new Error(
      "内置浏览器未连接：请确保正在使用 AutumnFlow 桌面端（Electron）运行，或等待桌面端主进程完成桥接重连。",
    );
  }
  return active(command);
}

/**
 * Attach `/browser-bridge` WebSocket server to the Studio MCP HTTP server so
 * Electron main process can connect and serve `browser_*` commands natively.
 */
export async function attachBrowserRelay(server: Server): Promise<() => void> {
  const { WebSocketServer } = await import("ws");
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 12 * 1024 * 1024, // allow base64 JPEG/PNG screenshots
  });

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reqPath = (req.url || "").split("?")[0];
    if (reqPath !== BROWSER_BRIDGE_ROUTE) return;

    const check = gatewayAuthHeaders(
      new Request(`http://127.0.0.1${BROWSER_BRIDGE_ROUTE}`, {
        headers: {
          host: req.headers.host ?? "",
          authorization: req.headers.authorization ?? "",
        },
      }),
    );
    if (req.headers.origin || !check.ok) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      const pending = new Map<string, PendingRequest>();

      const executor: BrowserCommandExecutor = (command) =>
        new Promise<BrowserCommandResult>((resolve, reject) => {
          if (ws.readyState !== ws.OPEN) {
            reject(new Error("内置浏览器桥接连接已断开"));
            return;
          }
          if (pending.size >= 32) {
            reject(new Error("内置浏览器并发请求过多，请稍后重试"));
            return;
          }
          const key = randomUUID();
          const timeoutMs = command.action === "open" || command.action === "screenshot" ? 35_000 : 20_000;
          const timer = setTimeout(() => {
            pending.delete(key);
            reject(new Error(`浏览器操作超时 (${command.action})`));
          }, timeoutMs);
          pending.set(key, { resolve, reject, timer });
          ws.send(JSON.stringify({ key, command }));
        });

      remoteExecutors.add(executor);

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            key?: unknown;
            ok?: unknown;
            result?: unknown;
            error?: unknown;
          };
          if (typeof msg.key !== "string") return;
          const entry = pending.get(msg.key);
          if (!entry) return;
          clearTimeout(entry.timer);
          pending.delete(msg.key);
          if (msg.ok) {
            entry.resolve(msg.result as BrowserCommandResult);
          } else {
            entry.reject(new Error(typeof msg.error === "string" ? msg.error : "浏览器命令执行失败"));
          }
        } catch {
          ws.terminate();
        }
      });

      const cleanup = () => {
        remoteExecutors.delete(executor);
        for (const [, entry] of pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("内置浏览器桥接连接已关闭"));
        }
        pending.clear();
      };

      ws.on("error", () => {
        cleanup();
        ws.terminate();
      });
      ws.on("close", cleanup);
    });
  };

  server.on("upgrade", upgrade);

  return () => {
    server.off("upgrade", upgrade);
    for (const client of wss.clients) client.terminate();
    wss.close();
  };
}
