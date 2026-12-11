/**
 * Client & lifecycle discovery for attaching HTTP gateways (`server/index.ts`,
 * `server/node.ts`, `desktop/host.ts`) to a standalone persistent `StudioCore`
 * daemon.
 *
 * Guarantees:
 * - If an external daemon is already healthy (for the matching `mode`) or
 *   `AUTUMNFLOW_DAEMON=1` / `AUTUMNFLOW_DAEMON_URL` is configured, the gateway
 *   attaches transparently without opening SQLite or spawning ACP agents.
 * - Shutting down or hot-reloading the gateway NEVER terminates the daemon.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveRuntimeConfig, type RuntimeMode } from "../../shared/runtime-config";
import { STUDIO_CONTRACTS_FINGERPRINT } from "../../shared/contracts";
import type { OpenDurableKernelOptions } from "../durable";
import { startStudioCore, type StudioCore } from "../studio-core";
import { resolveAppHome } from "../universal/app-paths";
import { ensureGatewayToken } from "../universal/security";
import {
  DAEMON_PROTOCOL_VERSION,
  daemonChordWsUrl,
  daemonHttpBaseUrl,
  isProcessAlive,
  readDaemonDescriptor,
  removeDaemonDescriptor,
  type DaemonActiveWorkSummary,
  type DaemonDescriptor,
  type DaemonHealthResponse,
} from "./protocol";

export interface StudioDaemonClientOptions {
  baseUrl: string;
  token: string;
  descriptor: DaemonDescriptor;
}

export class StudioDaemonClient {
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly descriptor: DaemonDescriptor;

  constructor(options: StudioDaemonClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.wsUrl = daemonChordWsUrl(this.baseUrl);
    this.token = options.token;
    this.descriptor = options.descriptor;
  }

  async health(timeoutMs = 2_000): Promise<DaemonHealthResponse | null> {
    return probeDaemonUrl(this.baseUrl, this.token, timeoutMs);
  }

  async activeWork(timeoutMs = 2_500): Promise<DaemonActiveWorkSummary | null> {
    try {
      const res = await fetch(`${this.baseUrl}/daemon/universal/active-work`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { ok?: boolean; work?: DaemonActiveWorkSummary };
      return body?.ok && body.work ? body.work : null;
    } catch {
      return null;
    }
  }

  async proxyUniversalRequest(daemonPath: string, req: Request): Promise<Response> {
    const incomingUrl = new URL(req.url);
    const targetUrl = new URL(daemonPath, this.baseUrl);
    targetUrl.search = incomingUrl.search;

    const headers = new Headers();
    const contentType = req.headers.get("content-type");
    if (contentType) headers.set("content-type", contentType);
    const accept = req.headers.get("accept");
    if (accept) headers.set("accept", accept);
    headers.set("authorization", `Bearer ${this.token}`);

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const body = hasBody ? await req.arrayBuffer() : undefined;

    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body,
    });

    const outHeaders = new Headers();
    const respType = upstream.headers.get("content-type");
    if (respType) outHeaders.set("content-type", respType);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  }

  async requestShutdown(
    options: number | { timeoutMs?: number; drain?: boolean; drainTimeoutMs?: number } = 3_000,
  ): Promise<boolean> {
    const opts = typeof options === "number" ? { timeoutMs: options } : options;
    const timeoutMs = opts.timeoutMs ?? 3_000;
    try {
      const hasBody = opts.drain !== undefined || opts.drainTimeoutMs !== undefined;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
      };
      if (hasBody) headers["Content-Type"] = "application/json";
      const res = await fetch(`${this.baseUrl}/daemon/shutdown`, {
        method: "POST",
        headers,
        body: hasBody
          ? JSON.stringify({
              drain: Boolean(opts.drain),
              ...(opts.drainTimeoutMs !== undefined ? { timeoutMs: opts.drainTimeoutMs } : {}),
            })
          : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

/** Discriminated union for how the gateway connects to StudioCore. */
export type StudioBackendHandle =
  | { readonly kind: "local"; readonly core: StudioCore }
  | {
      readonly kind: "daemon";
      readonly client: StudioDaemonClient;
      readonly spawnedByGateway: boolean;
    };

let activeDaemonClient: StudioDaemonClient | null = null;

export function getActiveDaemonClient(): StudioDaemonClient | null {
  return activeDaemonClient;
}

export function setActiveDaemonClient(client: StudioDaemonClient | null): void {
  activeDaemonClient = client;
}

export async function probeDaemonUrl(
  baseUrl: string,
  token: string,
  timeoutMs = 1_500,
): Promise<DaemonHealthResponse | null> {
  try {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const res = await fetch(`${cleanBase}/daemon/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<DaemonHealthResponse>;
    if (!data?.ok || data.protocolVersion !== DAEMON_PROTOCOL_VERSION) return null;
    return data as DaemonHealthResponse;
  } catch {
    return null;
  }
}

export interface ProbeDaemonOptions {
  mode?: RuntimeMode;
  daemonUrl?: string;
  token?: string;
  appHome?: string;
}

/**
 * Probe either an explicit `daemonUrl` or `<appHome>/daemon[-dev].json`.
 * Automatically cleans up stale descriptor files left by crashed daemons.
 */
export async function probeExistingDaemon(
  options: ProbeDaemonOptions = {},
): Promise<StudioDaemonClient | null> {
  const runtime = resolveRuntimeConfig();
  const mode = options.mode ?? runtime.mode;
  const appHome = options.appHome ?? resolveAppHome();
  const token = options.token ?? ensureGatewayToken();

  const explicitUrl = options.daemonUrl ?? runtime.daemonUrl;
  if (explicitUrl) {
    const health = await probeDaemonUrl(explicitUrl, token, 2_000);
    if (!health) return null;
    return new StudioDaemonClient({
      baseUrl: explicitUrl,
      token,
      descriptor: {
        protocolVersion: DAEMON_PROTOCOL_VERSION,
        contractsFingerprint: health.contractsFingerprint,
        pid: health.pid,
        host: health.host,
        port: health.port,
        mcpPort: health.mcpPort,
        mode: health.mode,
        dbPath: health.dbPath,
        startedAt: health.startedAt,
      },
    });
  }

  const descriptor = readDaemonDescriptor(mode, appHome);
  if (!descriptor) return null;

  if (!isProcessAlive(descriptor.pid)) {
    removeDaemonDescriptor(mode, descriptor.pid, appHome);
    return null;
  }

  const baseUrl = daemonHttpBaseUrl(descriptor);
  const health = await probeDaemonUrl(baseUrl, token, 1_500);
  if (!health || health.mode !== mode) {
    if (!isProcessAlive(descriptor.pid)) {
      removeDaemonDescriptor(mode, descriptor.pid, appHome);
    }
    return null;
  }

  return new StudioDaemonClient({
    baseUrl,
    token,
    descriptor: {
      ...descriptor,
      contractsFingerprint: health.contractsFingerprint ?? descriptor.contractsFingerprint,
    },
  });
}

export interface SpawnDaemonOptions {
  mode?: RuntimeMode;
  daemonPort?: number;
  mcpPort?: number;
  appHome?: string;
  token?: string;
  entryScript?: string;
  timeoutMs?: number;
}

function resolveDefaultDaemonEntry(): { command: string; args: string[]; envExtra?: Record<string, string> } {
  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, "electron-dist", "daemon.cjs"),
    path.join(__dirname, "daemon.cjs"),
    path.join(cwd, "server", "daemon-cli.ts"),
  ];

  // Under Electron-as-Node (packaged desktop host), always prefer bundled daemon.cjs.
  if (process.env.ELECTRON_RUN_AS_NODE === "1" || !isBun) {
    for (const c of candidates) {
      if (c.endsWith(".cjs") && fs.existsSync(c)) {
        return {
          command: process.execPath,
          args: [c],
          envExtra: process.env.ELECTRON_RUN_AS_NODE === "1" ? { ELECTRON_RUN_AS_NODE: "1" } : undefined,
        };
      }
    }
  }

  const tsEntry = path.join(cwd, "server", "daemon-cli.ts");
  if (isBun && fs.existsSync(tsEntry)) {
    return { command: process.execPath, args: [tsEntry] };
  }

  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return { command: process.execPath, args: [c] };
    }
  }
  throw new Error("Unable to locate AutumnFlow daemon entry script (server/daemon-cli.ts or electron-dist/daemon.cjs).");
}

/**
 * Spawn a detached persistent `StudioCore` daemon process and wait until its
 * `/daemon/health` endpoint responds.
 */
export async function spawnDetachedDaemon(
  options: SpawnDaemonOptions = {},
): Promise<StudioDaemonClient> {
  const runtime = resolveRuntimeConfig();
  const mode = options.mode ?? runtime.mode;
  const appHome = options.appHome ?? resolveAppHome();
  const token = options.token ?? ensureGatewayToken();
  const timeoutMs = options.timeoutMs ?? 15_000;

  const entry = options.entryScript
    ? { command: process.execPath, args: [options.entryScript] }
    : resolveDefaultDaemonEntry();

  const child = spawn(entry.command, [...entry.args, "run"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      ...entry.envExtra,
      ACP_RUNTIME_MODE: mode,
      ACP_GATEWAY_TOKEN: token,
      AUTUMNFLOW_HOME: appHome,
      AUTUMNFLOW_DAEMON_PORT: String(options.daemonPort ?? runtime.daemonPort),
      MCP_PORT: String(options.mcpPort ?? runtime.mcpPort),
    },
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const client = await probeExistingDaemon({ mode, token, appHome });
    if (client) return client;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(`Timed out after ${timeoutMs}ms waiting for AutumnFlow StudioCore daemon to become ready.`);
}

export interface EnsureDaemonOptions extends SpawnDaemonOptions {
  daemonUrl?: string;
}

/** Return an attached client to a healthy running daemon, spawning one if needed. */
export async function ensureStudioDaemon(
  options: EnsureDaemonOptions = {},
): Promise<{ client: StudioDaemonClient; spawned: boolean }> {
  const existing = await probeExistingDaemon({
    mode: options.mode,
    daemonUrl: options.daemonUrl,
    token: options.token,
    appHome: options.appHome,
  });
  if (existing) {
    return { client: existing, spawned: false };
  }
  if (options.daemonUrl) {
    throw new Error(`Configured AUTUMNFLOW_DAEMON_URL (${options.daemonUrl}) is unreachable.`);
  }
  const client = await spawnDetachedDaemon(options);
  return { client, spawned: true };
}

export interface DrainAndRestartDaemonOptions extends SpawnDaemonOptions {
  /** Wait for running turns to finish before stopping (default: true). */
  drain?: boolean;
  /** Maximum time to wait for active turns to drain before forcing shutdown (default: 300s). */
  drainTimeoutMs?: number;
}

/**
 * Gracefully drain (or immediately stop) the running daemon for `mode` and start
 * a fresh detached daemon so newly queued `InboxDoc` prompts resume automatically.
 */
export async function drainAndRestartDaemon(
  options: DrainAndRestartDaemonOptions = {},
): Promise<{ previousPid: number | null; drained: boolean; client: StudioDaemonClient }> {
  const runtime = resolveRuntimeConfig();
  const mode = options.mode ?? runtime.mode;
  const appHome = options.appHome ?? resolveAppHome();
  const token = options.token ?? ensureGatewayToken();
  const drain = options.drain ?? true;
  const drainTimeoutMs = options.drainTimeoutMs ?? 300_000;

  let previousPid: number | null = null;
  const existing = await probeExistingDaemon({ mode, token, appHome });
  if (existing) {
    previousPid = existing.descriptor.pid;
    await existing.requestShutdown({ drain, drainTimeoutMs });
    const waitDeadline = Date.now() + (drain ? drainTimeoutMs + 10_000 : 10_000);
    while (Date.now() < waitDeadline) {
      if (!isProcessAlive(previousPid)) break;
      const stillHealthy = await existing.health(800);
      if (!stillHealthy && !isProcessAlive(previousPid)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!isProcessAlive(previousPid)) {
      removeDaemonDescriptor(mode, previousPid, appHome);
    }
  }

  const client = await spawnDetachedDaemon({
    ...options,
    mode,
    appHome,
    token,
  });
  return { previousPid, drained: drain, client };
}

export interface ResolveStudioBackendOptions {
  mode?: RuntimeMode;
  daemonEnabled?: boolean;
  daemonUrl?: string;
  daemonPort?: number;
  mcpPort?: number;
  appHome?: string;
  kernel?: OpenDurableKernelOptions;
  entryScript?: string;
}

async function recycleIdleMismatchedDaemon(
  client: StudioDaemonClient,
  mode: RuntimeMode,
  appHome: string,
): Promise<"recycled" | "busy"> {
  const health = await client.health();
  if (!health) return "recycled";
  const work = health.activeWork;
  const activeCount =
    (work?.activeTurns ?? 0) +
    (work?.pendingPermissions ?? 0) +
    (work?.pendingElicitations ?? 0);
  if (activeCount > 0) {
    console.warn(
      `[Daemon] Running daemon pid=${health.pid} serves older Chord contracts while ${activeCount} active task(s) are running; keeping it alive. Run "bun run daemon:restart${mode === "development" ? " -- --dev" : ""}" to drain and upgrade cleanly.`,
    );
    return "busy";
  }

  console.log(
    `[Daemon] Detected Chord contract update on idle daemon pid=${health.pid}; gracefully recycling daemon...`,
  );
  await client.requestShutdown();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(health.pid)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!isProcessAlive(health.pid)) {
    removeDaemonDescriptor(mode, health.pid, appHome);
  }
  return "recycled";
}

/**
 * Resolve how the gateway connects to `StudioCore`:
 * 1. If `daemonUrl` is configured or an existing healthy daemon is running -> attach to daemon
 *    (if a local managed daemon is idle with a stale Chord contract fingerprint, recycle & upgrade it automatically).
 * 2. Else if `daemonEnabled` (`AUTUMNFLOW_DAEMON=1` / `--daemon`) -> spawn detached daemon & attach.
 * 3. Otherwise -> start `StudioCore` in-process (classic zero-config mode).
 */
export async function resolveStudioBackend(
  options: ResolveStudioBackendOptions = {},
): Promise<StudioBackendHandle> {
  const runtime = resolveRuntimeConfig();
  const mode = options.mode ?? runtime.mode;
  const daemonEnabled = options.daemonEnabled ?? runtime.daemonEnabled;
  const daemonUrl = options.daemonUrl ?? runtime.daemonUrl;
  const appHome = options.appHome ?? resolveAppHome();

  const existing = await probeExistingDaemon({ mode, daemonUrl, appHome });
  if (existing) {
    const mismatch =
      !daemonUrl &&
      existing.descriptor.contractsFingerprint !== STUDIO_CONTRACTS_FINGERPRINT;
    if (mismatch) {
      const outcome = await recycleIdleMismatchedDaemon(existing, mode, appHome);
      if (outcome === "recycled") {
        const fresh = await spawnDetachedDaemon({
          mode,
          daemonPort: options.daemonPort ?? runtime.daemonPort,
          mcpPort: options.mcpPort ?? runtime.mcpPort,
          appHome,
          entryScript: options.entryScript,
        });
        setActiveDaemonClient(fresh);
        return { kind: "daemon", client: fresh, spawnedByGateway: true };
      }
    }
    setActiveDaemonClient(existing);
    return { kind: "daemon", client: existing, spawnedByGateway: false };
  }

  if (daemonUrl) {
    throw new Error(`Configured AUTUMNFLOW_DAEMON_URL (${daemonUrl}) is not reachable.`);
  }

  if (daemonEnabled) {
    const client = await spawnDetachedDaemon({
      mode,
      daemonPort: options.daemonPort ?? runtime.daemonPort,
      mcpPort: options.mcpPort ?? runtime.mcpPort,
      appHome,
      entryScript: options.entryScript,
    });
    setActiveDaemonClient(client);
    return { kind: "daemon", client, spawnedByGateway: true };
  }

  setActiveDaemonClient(null);
  const core = await startStudioCore(options.kernel);
  return { kind: "local", core };
}
