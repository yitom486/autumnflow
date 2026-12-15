import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const TEST_TOKEN = "a".repeat(64);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function findChromeExecutable(): string | undefined {
  const envPath = process.env.PLAYWRIGHT_CHROME_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
          ];
  return candidates.find((p) => fs.existsSync(p));
}

async function waitForHttp(
  url: string,
  headers?: Record<string, string>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(1_500) });
      if (res.ok) return;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr})`);
}

async function killProcess(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && proc.exitCode === null) {
    await new Promise((r) => setTimeout(r, 80));
  }
  if (proc.exitCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

export interface LaunchedWebStack {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  gatewayPort: number;
  daemonPort: number;
  token: string;
  tmpDir: string;
  workspaceA: string;
  workspaceB: string;
  pageErrors: Error[];
  http5xx: Array<{ url: string; status: number; body: string }>;
  appUrl: (cwd?: string) => string;
  restartGateway: () => Promise<void>;
  restartDaemon: (opts?: { drain?: boolean; extraEnv?: Record<string, string> }) => Promise<void>;
  /** Hard-kill the daemon with SIGKILL (simulating an abrupt crash / OOM) and boot a fresh daemon on the same SQLite DB. */
  crashAndRestartDaemon: (opts?: { extraEnv?: Record<string, string> }) => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Launch a real isolated full-stack AutumnFlow instance for Chromium E2E:
 * - Real standalone Chord StudioCore daemon (SQLite WAL + MCP + RuntimeManager)
 * - Real Bun HTTP Gateway attached to that daemon, serving built `dist/`
 * - Local stdio fixtures for ACP and native Codex App Server steering
 * - Real headless Chromium connected via Playwright
 */
export async function launchWebStack(options?: {
  defaultAgentId?: string;
  extraEnv?: Record<string, string>;
}): Promise<LaunchedWebStack> {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "af-web-e2e-")));
  const appHome = path.join(tmpDir, "home");
  const workspaceA = path.join(tmpDir, "workspace-a");
  const workspaceB = path.join(tmpDir, "workspace-b");
  fs.mkdirSync(appHome, { recursive: true });
  fs.mkdirSync(workspaceA, { recursive: true });
  fs.mkdirSync(workspaceB, { recursive: true });
  fs.writeFileSync(path.join(workspaceA, "README.md"), "# Workspace A\n", "utf8");
  fs.writeFileSync(path.join(workspaceB, "README.md"), "# Workspace B\n", "utf8");

  const daemonPort = await freePort();
  const gatewayPort = await freePort();
  const mcpPort = await freePort();

  const bunBin = process.platform === "win32" ? "bun.exe" : "bun";
  const mockFixture = path.join(projectRoot, "tests/fixtures/mock-acp-agent.ts");
  const agentsJson = JSON.stringify([
    {
      id: "mock-alpha",
      name: "mock-alpha",
      title: "Alpha Runtime",
      description: "E2E mock stdio runtime A",
      command: bunBin,
      args: ["run", mockFixture],
      env: { MOCK_PERMISSION_MODES: "1" },
      defaultCwd: workspaceA,
      builtin: false,
    },
    {
      id: "mock-native",
      runtimeId: "codex-native",
      name: "mock-native",
      title: "Native Fixture",
      command: process.execPath,
      args: [path.join(projectRoot, "tests/fixtures/mock-codex-app-server.mjs"), "--studio"],
      defaultCwd: workspaceA,
    },
    {
      id: "mock-beta",
      name: "mock-beta",
      title: "Beta Runtime",
      description: "E2E mock stdio runtime B",
      command: bunBin,
      args: ["run", mockFixture],
      env: { MOCK_PERMISSION_MODES: "1" },
      defaultCwd: workspaceA,
      builtin: false,
    },
  ]);

  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ACP_RUNTIME_MODE: "production",
    AUTUMNFLOW_HOME: appHome,
    ACP_GATEWAY_TOKEN: TEST_TOKEN,
    ACP_AGENTS_JSON: agentsJson,
    // E2E must serve the freshly built repo dist. An ambient
    // ACP_PUBLIC_DIR (e.g. set when running inside the packaged app) points at
    // app.asar/dist and would make every page "Not Found".
    ACP_PUBLIC_DIR: process.env.ACP_E2E_PUBLIC_DIR || path.join(projectRoot, "dist"),
    AUTUMNFLOW_DAEMON_PORT: String(daemonPort),
    MCP_PORT: String(mcpPort),
    PORT: String(gatewayPort),
    ACP_DISABLE_UI_PROMPT_HINT: "1",
    MOCK_TRACK_DELETES: "1",
    ...(options?.extraEnv ?? {}),
  };

  let daemonProc: ChildProcess | null = null;
  let gatewayProc: ChildProcess | null = null;

  const startDaemon = async (extraEnv?: Record<string, string>) => {
    daemonProc = spawn(bunBin, [path.join(projectRoot, "server/daemon-cli.ts"), "run"], {
      cwd: projectRoot,
      env: { ...sharedEnv, ...(extraEnv ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    daemonProc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[E2E Daemon] ${msg}`);
    });
    await waitForHttp(`http://127.0.0.1:${daemonPort}/daemon/health`, {
      Authorization: `Bearer ${TEST_TOKEN}`,
    });
  };

  const startGateway = async () => {
    gatewayProc = spawn(bunBin, [path.join(projectRoot, "server/index.ts")], {
      cwd: projectRoot,
      env: {
        ...sharedEnv,
        AUTUMNFLOW_DAEMON: "1",
        AUTUMNFLOW_DAEMON_URL: `http://127.0.0.1:${daemonPort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    gatewayProc.stderr?.on("data", (chunk) => {
      const msg = chunk.toString().trim();
      if (msg) console.error(`[E2E Gateway] ${msg}`);
    });
    await waitForHttp(`http://127.0.0.1:${gatewayPort}/api/universal/daemon`, {
      Authorization: `Bearer ${TEST_TOKEN}`,
    });
  };

  await startDaemon();
  await startGateway();

  const executablePath = findChromeExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ["--no-sandbox", "--disable-gpu"],
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();

  const pageErrors: Error[] = [];
  const http5xx: Array<{ url: string; status: number; body: string }> = [];
  page.on("pageerror", (err) => pageErrors.push(err));
  page.on("response", async (res) => {
    if (res.status() >= 500) {
      let body = "";
      try {
        body = await res.text();
      } catch {
        // ignore
      }
      http5xx.push({ url: res.url(), status: res.status(), body });
    }
  });

  const appUrl = (cwd = workspaceA, agentId = options?.defaultAgentId) =>
    `http://127.0.0.1:${gatewayPort}/?token=${TEST_TOKEN}&cwd=${encodeURIComponent(cwd)}${agentId ? `&agent=${encodeURIComponent(agentId)}` : ""}`;

  if (options?.defaultAgentId) {
    await context.addInitScript((agentId) => {
      if (window.top !== window) return;
      if (!localStorage.getItem("acp_active_agent_id_v1")) {
        localStorage.setItem("acp_active_agent_id_v1", agentId);
      }
    }, options.defaultAgentId);
  }

  await page.goto(appUrl(workspaceA), { waitUntil: "domcontentloaded" });

  const restartGateway = async () => {
    await killProcess(gatewayProc);
    gatewayProc = null;
    await startGateway();
  };

  const restartDaemon = async (opts?: { drain?: boolean; extraEnv?: Record<string, string> }) => {
    await fetch(`http://127.0.0.1:${daemonPort}/daemon/shutdown`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ drain: Boolean(opts?.drain), timeoutMs: 10_000 }),
    }).catch(() => {});
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && daemonProc && daemonProc.exitCode === null) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await killProcess(daemonProc);
    daemonProc = null;
    await startDaemon(opts?.extraEnv);
  };

  const crashAndRestartDaemon = async (opts?: { extraEnv?: Record<string, string> }) => {
    const proc = daemonProc;
    daemonProc = null;
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      try {
        proc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await Promise.race([exited, new Promise((r) => setTimeout(r, 4_000))]);
    }
    await startDaemon(opts?.extraEnv);
  };

  const cleanup = async () => {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    await killProcess(gatewayProc);
    await killProcess(daemonProc);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return {
    browser,
    context,
    page,
    gatewayPort,
    daemonPort,
    token: TEST_TOKEN,
    tmpDir,
    workspaceA,
    workspaceB,
    pageErrors,
    http5xx,
    appUrl,
    restartGateway,
    restartDaemon,
    crashAndRestartDaemon,
    cleanup,
  };
}
