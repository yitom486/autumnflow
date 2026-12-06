import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  createClaudeSdkPlugin,
  getRuntimePlugin,
  type AgentRpcEndpoint,
  type AgentTransportPort,
  type CreateClaudeSdkPluginOptions,
} from "@yitom/acp-client/plugin";
import type { AgentProfile } from "./types";

type ClaudeSdkModule = Awaited<ReturnType<NonNullable<CreateClaudeSdkPluginOptions["loadSdk"]>>>;

export function nativeRuntime(profile: AgentProfile, executable?: string) {
  if (profile.runtimeId === "claude-sdk") return createClaudeSdkPlugin({
    requireLocalCli: true,
    ...(executable ? { resolveExecutable: () => executable } : {}),
    // A literal import lets the Electron host bundle the JS SDK. The locally
    // installed Claude binary is resolved separately and stays outside ASAR.
    loadSdk: async () => await import("@anthropic-ai/claude-agent-sdk") as unknown as ClaudeSdkModule,
  });
  if (profile.runtimeId === "codex-native") return getRuntimePlugin(profile.runtimeId);
  return undefined;
}

/** A Windows child can resolve the process account's home before USERPROFILE. */
export function nativeCodexHome(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODEX_HOME?.trim()) return env.CODEX_HOME;
  if (process.platform === "win32" && env.USERPROFILE && isAbsolute(env.USERPROFILE)) {
    const home = join(env.USERPROFILE, ".codex");
    if (existsSync(home)) return home;
  }
  return undefined;
}

type NativeRuntimeId = NonNullable<AgentProfile["runtimeId"]>;
const authenticatedMethods = new Set(["session/new", "session/load", "session/resume", "session/fork", "session/prompt"]);

/** Native options supplied by the host to acp-client's provider transport. */
export function withNativePolicy(transport: AgentTransportPort, runtimeId: NativeRuntimeId, env: NodeJS.ProcessEnv): AgentTransportPort {
  return {
    ...transport,
    ...(transport.launch && {
      launch: request => transport.launch!({ ...request, envRemove: [...(request.envRemove ?? []), "CLAUDE_CODE_OAUTH_TOKEN"] }),
    }),
    connect(input) {
      const connection = transport.connect(input);
      const { endpoint } = connection;
      let needsLogin = false;
      const requireLogin = (method: string) => {
        if (!authenticatedMethods.has(method)) return;
        if (runtimeId === "codex-native" && needsLogin) {
          throw new acp.RequestError(-32000, "请先使用 codex login 登录，再重新连接。");
        }
        if (runtimeId === "claude-sdk" && !env.ANTHROPIC_API_KEY?.trim() &&
            env.CLAUDE_CODE_USE_BEDROCK !== "1" && env.CLAUDE_CODE_USE_VERTEX !== "1" && env.CLAUDE_CODE_USE_FOUNDRY !== "1") {
          throw new acp.RequestError(-32000, "Claude Agent SDK 需要 ANTHROPIC_API_KEY 或官方支持的云提供商配置。");
        }
      };
      return {
        ...connection,
        endpoint: {
          ...endpoint,
          async request<T>(method: string, params?: unknown, options?: Parameters<AgentRpcEndpoint["request"]>[2]) {
            requireLogin(method);
            if (method === "initialize") {
              const init = await endpoint.request<acp.InitializeResponse>(method, params, options);
              needsLogin = Boolean(init.authMethods?.length);
              return {
                ...init,
                agentCapabilities: {
                  ...init.agentCapabilities,
                  sessionCapabilities: { ...init.agentCapabilities?.sessionCapabilities, fork: {} },
                  ...(runtimeId === "codex-native" ? { auth: { logout: {} } } : {}),
                },
              } as T;
            }
            if (runtimeId === "codex-native" && method === "session/list") {
              params = { ...params as object, modelProviders: [], sourceKinds: ["cli", "vscode", "appServer"] };
            }
            if (runtimeId === "codex-native" && ["session/new", "session/load", "session/resume"].includes(method)) {
              params = { ...params as object, nativeOptions: { approvalPolicy: "on-request", sandbox: "workspace-write" } };
            }
            return endpoint.request<T>(method, params, options);
          },
          async requestWithActivity(method, params, options) {
            requireLogin(method);
            return endpoint.requestWithActivity(method, params, options);
          },
        },
      };
    },
  };
}
