import {
  SYSTEM_DEFAULT_ACCOUNT_ID,
  resolveAccountProvider,
  supportedSignInModesFor,
  type AccountProviderId,
  type AgentAccountsSnapshot,
  type SignInMode,
} from "../../shared/agent-accounts";
import type { ManagedAccountsStore } from "./accounts-store";
import type { ManagedAgentRuntime } from "./agent-runtime";
import type { HostSignInManager } from "./host-sign-in";

export interface RuntimeAccountHost {
  readonly accountsStore: ManagedAccountsStore;
  readonly signInManager: HostSignInManager;
  getRuntime(agentId: string): ManagedAgentRuntime;
}

/**
 * Handles multi-account profile CRUD, snapshot switching, and OAuth/terminal
 * sign-in orchestration for managed agent runtimes.
 */
export class RuntimeAccountController {
  private readonly host: RuntimeAccountHost;

  constructor(host: RuntimeAccountHost) {
    this.host = host;
  }

  private resolveRuntimeAccountProvider(agentId: string): {
    runtime: ManagedAgentRuntime;
    provider: AccountProviderId;
  } {
    const runtime = this.host.getRuntime(agentId);
    const provider = resolveAccountProvider(
      runtime.profile.id,
      runtime.profile.runtimeId,
      runtime.profile.command,
    );
    if (!provider) {
      throw new Error(`智能体 "${agentId}" 暂不支持托管多账号切换`);
    }
    return { runtime, provider };
  }

  getAgentAccounts(agentId: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    const { activeAccountId, accounts } = this.host.accountsStore.listAccounts(provider);
    return {
      agentId,
      provider,
      supportedModes: supportedSignInModesFor(provider),
      activeAccountId,
      accounts,
      flow: this.host.signInManager.getFlow(agentId),
      canSaveCurrentSnapshot: this.host.accountsStore.canSaveCurrentSnapshot(provider),
    };
  }

  async selectAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    this.host.accountsStore.selectAccount(provider, accountId);
    await runtime.reconnectAfterAccountChange(`Switched ${provider} account to ${accountId}`);
    return this.getAgentAccounts(agentId);
  }

  createAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    if (provider !== "codex" && provider !== "opencode") {
      throw new Error("Antigravity 请先通过「Google 登录 / 换号」添加账号");
    }
    this.host.accountsStore.createManagedProfile(provider, label);
    return this.getAgentAccounts(agentId);
  }

  saveCurrentAgentAccount(agentId: string, label?: string): AgentAccountsSnapshot {
    const { provider } = this.resolveRuntimeAccountProvider(agentId);
    if (provider !== "antigravity") {
      throw new Error("仅 Antigravity 支持保存当前本机凭据快照");
    }
    const saved = this.host.accountsStore.saveCurrentAntigravitySnapshot(label);
    if (!saved) {
      throw new Error(
        "未检测到可读的本机 Antigravity 凭据文件（若使用系统钥匙串，请直接点击「Google 登录 / 换号」）。",
      );
    }
    return this.getAgentAccounts(agentId);
  }

  async deleteAgentAccount(agentId: string, accountId: string): Promise<AgentAccountsSnapshot> {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    const wasActive = this.host.accountsStore.getActiveAccountId(provider) === accountId;
    this.host.accountsStore.deleteAccount(provider, accountId);
    if (wasActive) {
      await runtime.reconnectAfterAccountChange(`Deleted active ${provider} account`);
    }
    return this.getAgentAccounts(agentId);
  }

  startAgentSignIn(
    agentId: string,
    opts: { mode?: SignInMode; accountId?: string; label?: string } = {},
  ): { snapshot: AgentAccountsSnapshot; terminal?: { ptyId: string; cwd: string } } {
    const { runtime, provider } = this.resolveRuntimeAccountProvider(agentId);
    const supported = supportedSignInModesFor(provider);
    const mode = opts.mode && supported.includes(opts.mode) ? opts.mode : supported[0]!;

    if (provider === "opencode") {
      const targetAccountId =
        opts.accountId?.trim() ||
        (opts.label?.trim()
          ? this.host.accountsStore.createManagedProfile("opencode", opts.label).id
          : this.host.accountsStore.getActiveAccountId("opencode"));
      const signInEnv = this.host.accountsStore.resolveSignInEnv("opencode", targetAccountId);
      const terminal = runtime.startManagedTerminalAuth(["auth", "login"], signInEnv, {
        provider: "opencode",
        accountId: targetAccountId,
      });
      return { snapshot: this.getAgentAccounts(agentId), terminal };
    }

    if (mode === "terminal") {
      throw new Error(`智能体 "${agentId}" 不支持终端登录模式`);
    }

    let targetAccountId = opts.accountId?.trim() || "";
    if (provider === "codex" && !targetAccountId) {
      targetAccountId = this.host.accountsStore.createManagedProfile("codex", opts.label).id;
    } else if (!targetAccountId) {
      targetAccountId = SYSTEM_DEFAULT_ACCOUNT_ID;
    }

    this.host.signInManager.start({
      agentId,
      provider,
      command: runtime.profile.command,
      baseEnv: { ...process.env, ...runtime.profile.env },
      mode,
      accountId: targetAccountId,
      onSignedIn: async () => {
        await runtime.reconnectAfterAccountChange(`Signed in ${provider} account`);
      },
    });
    return { snapshot: this.getAgentAccounts(agentId) };
  }

  submitAgentSignInCode(agentId: string, flowId: string, code: string): AgentAccountsSnapshot {
    this.resolveRuntimeAccountProvider(agentId);
    this.host.signInManager.submitCode(agentId, flowId, code);
    return this.getAgentAccounts(agentId);
  }

  cancelAgentSignIn(agentId: string, flowId?: string): AgentAccountsSnapshot {
    this.resolveRuntimeAccountProvider(agentId);
    this.host.signInManager.cancel(agentId, flowId);
    return this.getAgentAccounts(agentId);
  }
}
