/**
 * Host-managed structured sign-in runner for Antigravity, Codex (ChatGPT), and OpenCode.
 *
 * Replaces fragile raw-terminal-only prompts with an explicit state machine:
 *   starting -> waiting (OAuth URL / device code / callback paste) -> verifying -> signedIn | failed | cancelled | expired
 *
 * - Antigravity: runs `agy acp --login` with piped stdio, extracts the official Google OAuth URL,
 *   accepts pasted callback URL or authorization code back into stdin, snapshots the token, and
 *   reconnects the runtime + refreshes quota.
 * - Codex: runs `codex login` (browser OAuth) or `codex login --device-auth` (remote/WSL device code)
 *   inside the selected or newly created isolated `CODEX_HOME`, extracts URL/userCode, verifies
 *   credentials, activates the account, and reconnects Codex.
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  SIGN_IN_SETTLED_PHASES,
  parseAgyLoginAnswer,
  parseAgyLoginLink,
  parseCodexDeviceAuthPrompt,
  parseCodexLoginAuthUrl,
  stripAnsiEscapes,
  type AccountProviderId,
  type HostSignInFlowView,
  type SignInMode,
} from "../../shared/agent-accounts";
import { whichCommand } from "../universal/platform/spawn";
import { inspectCodexAuthHome, type ManagedAccountsStore } from "./accounts-store";

const OAUTH_FLOW_DEADLINE_MS = 300_000; // 5 min (Google OAuth / browser login)
const DEVICE_CODE_DEADLINE_MS = 900_000; // 15 min (OpenAI device code window)
const OUTPUT_TAIL_MAX_CHARS = 8_000;

export interface StartSignInParams {
  agentId: string;
  provider: AccountProviderId;
  command: string;
  baseEnv: NodeJS.ProcessEnv;
  mode: Exclude<SignInMode, "terminal">;
  accountId: string;
  onSignedIn: (agentId: string, provider: AccountProviderId, accountId: string) => Promise<void>;
}

interface ActiveFlow {
  view: HostSignInFlowView;
  child: ChildProcess | null;
  timer: ReturnType<typeof setTimeout> | null;
  answered: boolean;
  outputTail: string;
  targetCodexHome?: string;
  beforeAuthFingerprint?: string | null;
}

export type SignInProcessSpawner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => ChildProcess;

function defaultSpawner(command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const resolved = whichCommand(command, env.PATH) || command;
  return spawn(resolved, args, {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved),
  });
}

function summarizeFailure(tail: string, fallback: string): string {
  const plain = stripAnsiEscapes(tail)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("http"));
  const last = plain.slice(-2).join(" · ");
  return last ? `${fallback}：${last.slice(0, 220)}` : fallback;
}

export class HostSignInManager {
  private readonly flows = new Map<string, ActiveFlow>();
  private readonly spawnChild: SignInProcessSpawner;

  constructor(
    private readonly accountsStore: ManagedAccountsStore,
    spawner: SignInProcessSpawner = defaultSpawner,
  ) {
    this.spawnChild = spawner;
  }

  getFlow(agentId: string): HostSignInFlowView | null {
    return this.flows.get(agentId)?.view ?? null;
  }

  start(params: StartSignInParams): HostSignInFlowView {
    const existing = this.flows.get(params.agentId);
    if (existing && !SIGN_IN_SETTLED_PHASES.has(existing.view.phase)) {
      // Cancel superseded flow cleanly before starting a new sign-in.
      this.cancel(params.agentId, existing.view.flowId);
    }

    const now = Date.now();
    const flowId = randomUUID();
    const envOverrides = this.accountsStore.resolveSignInEnv(params.provider, params.accountId);
    const mergedEnv: NodeJS.ProcessEnv = { ...params.baseEnv, ...envOverrides };

    let args: string[];
    let needsCodeInput = false;
    let hint: string;
    let deadlineMs = OAUTH_FLOW_DEADLINE_MS;
    let targetCodexHome: string | undefined;
    let beforeAuthFingerprint: string | null | undefined;

    if (params.provider === "antigravity") {
      args = ["acp", "--login"];
      needsCodeInput = true;
      hint = "正在启动 Antigravity 登录，等待 Google 授权链接…";
    } else if (params.provider === "codex") {
      targetCodexHome = envOverrides.CODEX_HOME;
      beforeAuthFingerprint = targetCodexHome
        ? inspectCodexAuthHome(targetCodexHome).fingerprint
        : null;
      if (params.mode === "device-code") {
        args = ["login", "--device-auth"];
        deadlineMs = DEVICE_CODE_DEADLINE_MS;
        hint = "正在获取 OpenAI 一次性设备码…";
      } else {
        args = ["login"];
        hint = "正在启动 ChatGPT / Codex 浏览器登录…";
      }
    } else {
      throw new Error(`运行时 ${params.provider} 不支持结构化登录模式 ${params.mode}`);
    }

    const view: HostSignInFlowView = {
      flowId,
      agentId: params.agentId,
      provider: params.provider,
      accountId: params.accountId,
      mode: params.mode,
      phase: "starting",
      url: null,
      userCode: null,
      needsCodeInput,
      error: null,
      hint,
      startedAt: now,
      updatedAt: now,
    };

    const flow: ActiveFlow = {
      view,
      child: null,
      timer: null,
      answered: false,
      outputTail: "",
      targetCodexHome,
      beforeAuthFingerprint,
    };
    this.flows.set(params.agentId, flow);

    let child: ChildProcess;
    try {
      child = this.spawnChild(params.command, args, mergedEnv);
    } catch (err) {
      this.settle(flow, {
        phase: "failed",
        error: err instanceof Error ? err.message : String(err),
        hint: "启动登录进程失败，请确认对应 CLI 已安装并在 PATH 中。",
      });
      return flow.view;
    }
    flow.child = child;
    child.stdin?.on("error", () => {});

    flow.timer = setTimeout(() => {
      if (!SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
        this.settle(flow, {
          phase: "expired",
          error: "登录超时，请重新发起。",
          hint: null,
        });
      }
    }, deadlineMs);

    let lineBuffer = "";
    const handleChunk = (chunk: Buffer | string) => {
      if (SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      flow.outputTail = (flow.outputTail + text).slice(-OUTPUT_TAIL_MAX_CHARS);

      if (params.provider === "antigravity") {
        lineBuffer += text;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? "";
        for (const line of lines) {
          const link = parseAgyLoginLink(line);
          if (link && !flow.view.url) {
            this.updateView(flow, {
              phase: "waiting",
              url: link,
              hint: "请在浏览器完成 Google 登录，然后将回调页面地址或授权码粘贴到下方提交。",
            });
          }
        }
        // Also inspect buffered line in case `agy` does not trail with newline before prompting
        if (!flow.view.url && lineBuffer.includes("accounts.google.com")) {
          const link = parseAgyLoginLink(lineBuffer);
          if (link) {
            this.updateView(flow, {
              phase: "waiting",
              url: link,
              hint: "请在浏览器完成 Google 登录，然后将回调页面地址或授权码粘贴到下方提交。",
            });
          }
        }
        return;
      }

      if (params.provider === "codex") {
        if (params.mode === "device-code") {
          const prompt = parseCodexDeviceAuthPrompt(flow.outputTail);
          if (prompt && (!flow.view.userCode || flow.view.url !== prompt.url)) {
            this.updateView(flow, {
              phase: "waiting",
              url: prompt.url,
              userCode: prompt.userCode,
              hint: "打开上方链接并输入一次性设备码，完成后会自动生效并重连。",
            });
          }
        } else {
          const authUrl = parseCodexLoginAuthUrl(flow.outputTail);
          if (authUrl && !flow.view.url) {
            this.updateView(flow, {
              phase: "waiting",
              url: authUrl,
              hint: "请在浏览器完成 ChatGPT 登录（未自动弹出时可点击上方链接），完成后自动重连。",
            });
          }
        }
      }
    };

    child.stdout?.on("data", handleChunk);
    child.stderr?.on("data", handleChunk);

    child.once("error", (err) => {
      if (SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) return;
      this.settle(flow, {
        phase: "failed",
        error: `无法启动登录命令：${err.message}`,
        hint: null,
      });
    });

    child.once("close", (code) => {
      if (SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) return;
      if (code === 0) {
        this.updateView(flow, {
          phase: "verifying",
          hint: "登录成功，正在同步账号并重连智能体…",
        });
        void (async () => {
          try {
            if (params.provider === "antigravity") {
              this.accountsStore.saveCurrentAntigravitySnapshot();
            } else if (params.provider === "codex") {
              this.accountsStore.refreshCodexAccountMetadata(params.accountId, true);
            }
            await params.onSignedIn(params.agentId, params.provider, params.accountId);
            if (!SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
              this.settle(flow, {
                phase: "signedIn",
                error: null,
                hint: "登录完成，已切换账号并重连。",
              });
            }
          } catch (err) {
            if (!SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
              this.settle(flow, {
                phase: "failed",
                error: `登录已写入但重连失败：${err instanceof Error ? err.message : String(err)}`,
                hint: null,
              });
            }
          }
        })();
        return;
      }

      // If Codex exited non-zero after writing updated auth.json (rare Windows signal edge), double-check snapshot.
      if (params.provider === "codex" && flow.targetCodexHome) {
        const after = inspectCodexAuthHome(flow.targetCodexHome);
        if (after.signedIn && after.fingerprint && after.fingerprint !== flow.beforeAuthFingerprint) {
          this.accountsStore.refreshCodexAccountMetadata(params.accountId, true);
          void params.onSignedIn(params.agentId, params.provider, params.accountId).finally(() => {
            if (!SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
              this.settle(flow, {
                phase: "signedIn",
                error: null,
                hint: "检测到新登录凭据，已切换并重连。",
              });
            }
          });
          return;
        }
      }

      this.settle(flow, {
        phase: "failed",
        error: summarizeFailure(flow.outputTail, `登录进程异常退出（code ${code ?? "null"}）`),
        hint: null,
      });
    });

    return flow.view;
  }

  submitCode(agentId: string, flowId: string, pasted: string): HostSignInFlowView {
    const flow = this.flows.get(agentId);
    if (!flow || flow.view.flowId !== flowId || SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
      throw new Error("当前登录流程已失效，请重新发起登录。");
    }
    if (!flow.view.needsCodeInput || !flow.child?.stdin) {
      throw new Error("当前登录方式不需要提交授权码。");
    }
    if (flow.answered) {
      throw new Error("授权码已提交，请等待验证完成。");
    }
    const answer =
      flow.view.provider === "antigravity" ? parseAgyLoginAnswer(pasted) : pasted.trim();
    if (!answer) {
      throw new Error("请粘贴 Google 登录后的回调页面完整链接（https://antigravity.google/oauth-callback?code=...）或单行授权码。");
    }
    flow.answered = true;
    flow.child.stdin.end(`${answer}\n`);
    this.updateView(flow, {
      phase: "verifying",
      hint: "正在向 Antigravity 提交授权码并验证…",
    });
    return flow.view;
  }

  cancel(agentId: string, flowId?: string): HostSignInFlowView | null {
    const flow = this.flows.get(agentId);
    if (!flow) return null;
    if (flowId && flow.view.flowId !== flowId) return flow.view;
    if (!SIGN_IN_SETTLED_PHASES.has(flow.view.phase)) {
      this.settle(flow, {
        phase: "cancelled",
        error: null,
        hint: "已取消登录。",
      });
    }
    return flow.view;
  }

  dispose(): void {
    for (const [agentId] of this.flows) {
      this.cancel(agentId);
    }
    this.flows.clear();
  }

  private updateView(flow: ActiveFlow, patch: Partial<HostSignInFlowView>): void {
    flow.view = {
      ...flow.view,
      ...patch,
      updatedAt: Date.now(),
    };
  }

  private settle(flow: ActiveFlow, patch: Partial<HostSignInFlowView>): void {
    if (flow.timer) {
      clearTimeout(flow.timer);
      flow.timer = null;
    }
    this.updateView(flow, patch);
    if (flow.child && flow.child.exitCode === null && !flow.child.killed) {
      try {
        flow.child.kill();
      } catch {
        // ignore kill error
      }
    }
  }
}
