/**
 * Canonical single-best-runtime-per-agent catalog & `acp-client` v0.4.4 plugin
 * resolver.
 *
 * Every agent family is consolidated onto its single best protocol/runtime:
 * - codex       -> codex-native (`codex app-server`)
 * - claude      -> claude-sdk (`@anthropic-ai/claude-agent-sdk` + local `claude` CLI)
 * - antigravity -> antigravity-cli (`agy acp` + `antigravityCliDialect`)
 * - opencode    -> opencode (`opencode acp`, tier1-verified)
 * - cursor      -> cursor-cli (`agent acp` + `cursorDialect`)
 * - copilot     -> copilot (`copilot --acp --stdio` + `copilotDialect`)
 * - gemini      -> gemini (`gemini --acp`)
 * - deepseek    -> deepseek (`dsh --profile acp` + `dshDialect`)
 * - pi          -> pi-native (`pi --mode rpc` + `piJsonlRpcTransport`)
 *
 * Custom or official ACP Registry agents automatically inherit curated
 * dialects & error classifiers via `resolveRegistryDialectBundle()`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
  DEFAULT_RUNTIME_REGISTRY,
  discoverLocalRuntimes,
  emptyAcpAuthPreflight,
  findModelConfigOption,
  OFFICIAL_ACP_REGISTRY_URL,
  parseAcpConfigOptions,
  parseAcpRegistryDocument,
  type AcpRegistryCatalogDocument,
  type AcpRuntimeInfo,
  type AcpRuntimePlugin,
  type LocalRuntimeDiscoverySnapshot,
} from "@yitom/acp-client";
import {
  createClaudeSdkPlugin,
  resolveRegistryDialectBundle,
  type AgentRpcEndpoint,
  type AgentTransportPort,
  type CreateClaudeSdkPluginOptions,
} from "@yitom/acp-client/plugin";
import type { CustomAgentRecord, JsonValue } from "../../shared/durable-types";
import { toStrictJson } from "../../shared/durable-types";
import { createEnhancedAntigravityDialect } from "./antigravity-dialect";

export interface RuntimeAgentProfile {
  id: string;
  /** Canonical `@yitom/acp-client` runtime plugin ID (or custom ID). */
  runtimeId: string;
  name: string;
  title: string;
  description: string;
  homepage: string | null;
  command: string;
  args: string[];
  env: Record<string, string>;
  defaultCwd: string | null;
  authHint: string;
  installHint: string;
  builtin: boolean;
}

export interface ModelVariantGroupView {
  supported: boolean;
  configId: string | null;
  currentRawValue: string | null;
  currentFamily: string | null;
  currentEffort: string | null;
  families: Array<{
    id: string;
    label: string;
    description: string | null;
    efforts: Array<{ value: string; label: string }>;
    defaultEffort: string | null;
  }>;
}

type ClaudeSdkModule = Awaited<ReturnType<NonNullable<CreateClaudeSdkPluginOptions["loadSdk"]>>>;

/** Resolve Windows/Unix CODEX_HOME without clobbering explicit user env. */
export function resolveNativeCodexHome(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODEX_HOME?.trim()) return env.CODEX_HOME.trim();
  if (process.platform === "win32" && env.USERPROFILE && path.isAbsolute(env.USERPROFILE)) {
    const candidate = path.join(env.USERPROFILE, ".codex");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

function manifestFor(runtimeId: string): AcpRuntimeInfo {
  const manifest = DEFAULT_RUNTIME_REGISTRY.findManifest(runtimeId);
  if (!manifest) {
    throw new Error(`[runtime/catalog] Built-in acp-client runtime missing: ${runtimeId}`);
  }
  return manifest;
}

/**
 * The 9 built-in agent profiles — strictly one best runtime per agent family.
 */
export const BUILTIN_AGENT_PROFILES: readonly RuntimeAgentProfile[] = (() => {
  const codex = manifestFor("codex-native");
  const claude = manifestFor("claude-sdk");
  const agy = manifestFor("antigravity-cli");
  const opencode = manifestFor("opencode");
  const cursor = manifestFor("cursor-cli");
  const copilot = manifestFor("copilot");
  const gemini = manifestFor("gemini");
  const deepseek = manifestFor("deepseek");
  const pi = manifestFor("pi-native");

  return [
    {
      id: "codex",
      runtimeId: "codex-native",
      name: "codex-native",
      title: "Codex",
      description: "直连本机 OpenAI Codex App Server（原生 steer / fork / rewind / compact，零桥接）。",
      homepage: "https://learn.chatgpt.com/docs/app-server",
      command: codex.command,
      args: [...codex.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本机 Codex 登录（~/.codex 或 OPENAI_API_KEY）；未登录请在终端运行 codex login。",
      installHint: "安装或更新官方 Codex CLI：npm i -g @openai/codex，随后执行 codex login。",
      builtin: true,
    },
    {
      id: "claude",
      runtimeId: "claude-sdk",
      name: "claude-sdk",
      title: "Claude Code",
      description: "通过 Anthropic 官方 Claude Agent SDK 直连本机 Claude Code（原生 checkpoint fork / rewind / compact）。",
      homepage: "https://docs.anthropic.com/en/docs/claude-code",
      command: claude.command,
      args: [...claude.args],
      env: {},
      defaultCwd: null,
      authHint: "配置 ANTHROPIC_API_KEY 或官方云提供商（Bedrock / Vertex / Foundry）环境变量。",
      installHint: "请先安装并更新官方 Claude Code CLI（claude）。",
      builtin: true,
    },
    {
      id: "antigravity",
      runtimeId: "antigravity-cli",
      name: "antigravity-cli",
      title: "Antigravity",
      description: "Google Antigravity 原生 ACP 模式（agy acp + antigravityCliDialect，零 bunx 桥接）。",
      homepage: "https://antigravity.google",
      command: agy.command,
      args: [...agy.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本机 Antigravity CLI（agy）登录态，零额外配置。",
      installHint: "请安装最新版 Antigravity CLI（agy）并确保 `agy acp` 在 PATH 中可用。",
      builtin: true,
    },
    {
      id: "opencode",
      runtimeId: "opencode",
      name: "opencode",
      title: "OpenCode",
      description: "OpenCode 原生 ACP 服务（opencode acp，tier1-verified）。",
      homepage: "https://opencode.ai/docs/acp/",
      command: opencode.command,
      args: [...opencode.args],
      env: {},
      defaultCwd: null,
      authHint: "复用 `opencode auth login` 凭证或各 Provider 环境变量。",
      installHint: "安装 OpenCode CLI：npm i -g opencode-ai（或 bun add -g opencode-ai），并运行 opencode auth login。",
      builtin: true,
    },
    {
      id: "cursor",
      runtimeId: "cursor-cli",
      name: "cursor-cli",
      title: "Cursor CLI",
      description: "Cursor 官方 CLI 原生 ACP 模式（agent acp + cursorDialect 提问/待办/模型族）。",
      homepage: "https://cursor.com/docs/cli/acp",
      command: cursor.command,
      args: [...cursor.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本地 Cursor CLI 登录态；未登录可运行 `agent login`。",
      installHint: "请安装 Cursor CLI（agent），安装完成后运行 `agent login`。",
      builtin: true,
    },
    {
      id: "copilot",
      runtimeId: "copilot",
      name: "copilot",
      title: "Copilot CLI",
      description: "GitHub Copilot CLI 原生 ACP 模式（copilot --acp --stdio + copilotDialect）。",
      homepage: "https://github.com/features/copilot/cli",
      command: copilot.command,
      args: [...copilot.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本机 GitHub Copilot CLI 登录态。",
      installHint: "请安装支持 `--acp --stdio` 的最新版 GitHub Copilot CLI 并完成登录。",
      builtin: true,
    },
    {
      id: "gemini",
      runtimeId: "gemini",
      name: "gemini",
      title: "Gemini CLI",
      description: "Google Gemini CLI 原生 ACP 模式（gemini --acp）。",
      homepage: "https://github.com/google-gemini/gemini-cli",
      command: gemini.command,
      args: [...gemini.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本机 Gemini CLI 登录态或 GEMINI_API_KEY。",
      installHint: "安装官方 Gemini CLI（npm i -g @google/gemini-cli）并完成登录。",
      builtin: true,
    },
    {
      id: "deepseek",
      runtimeId: "deepseek",
      name: "deepseek",
      title: "DeepSeek Harness",
      description: "DeepSeek Harness 自动化 ACP 服务（dsh --profile acp + dshDialect）。",
      homepage: "https://deepseekdocs.com/en/docs/guides/acp-automation-server",
      command: deepseek.command,
      args: [...deepseek.args],
      env: {},
      defaultCwd: null,
      authHint: "使用 DeepSeek Harness 自身凭证或 DEEPSEEK_API_KEY。",
      installHint: "安装 @deepseek-ai/dsh（需 Node 22.19+ 或 24+）并配置 DEEPSEEK_API_KEY。",
      builtin: true,
    },
    {
      id: "pi",
      runtimeId: "pi-native",
      name: "pi-native",
      title: "Pi",
      description: "直连本机 Pi RPC 模式（pi --mode rpc，支持原生 steer / compact / model 族切换）。",
      homepage: "https://github.com/earendil-works/pi",
      command: pi.command,
      args: [...pi.args],
      env: {},
      defaultCwd: null,
      authHint: "复用本机 Pi 配置与 Provider API Key（~/.pi/ 或环境变量）。",
      installHint: "请安装 Pi CLI 并确保 `pi` 命令在 PATH 中可用。",
      builtin: true,
    },
  ] as const;
})();

const AUTHENTICATED_NATIVE_METHODS = new Set([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/prompt",
]);

/**
 * Wrap provider-native transports (`codex-native`, `claude-sdk`) with host
 * policy invariants:
 * - Strip `CLAUDE_CODE_OAUTH_TOKEN` on launch so `claude-sdk` only uses API key
 *   or official cloud providers.
 * - Preserve user's native `~/.codex/config.toml` approval/sandbox settings by
 *   only forwarding explicit `nativeOptions` overrides (never clobbering
 *   full-auto user defaults with hardcoded `"on-request"`).
 * - Advertise `fork` & `auth.logout` capabilities consistently.
 */
function withNativePolicy(
  transport: AgentTransportPort,
  runtimeId: "codex-native" | "claude-sdk",
  env: NodeJS.ProcessEnv,
): AgentTransportPort {
  return {
    ...transport,
    ...(transport.launch
      ? {
          launch: (request) =>
            transport.launch!({
              ...request,
              envRemove: [...(request.envRemove ?? []), "CLAUDE_CODE_OAUTH_TOKEN"],
            }),
        }
      : {}),
    connect(input) {
      const connection = transport.connect(input);
      const { endpoint } = connection;
      let needsLogin = false;

      const requireLogin = (method: string) => {
        if (!AUTHENTICATED_NATIVE_METHODS.has(method)) return;
        if (runtimeId === "codex-native" && needsLogin) {
          throw new acp.RequestError(-32000, "请先使用 codex login 登录，再重新连接。");
        }
        if (
          runtimeId === "claude-sdk" &&
          !env.ANTHROPIC_API_KEY?.trim() &&
          env.CLAUDE_CODE_USE_BEDROCK !== "1" &&
          env.CLAUDE_CODE_USE_VERTEX !== "1" &&
          env.CLAUDE_CODE_USE_FOUNDRY !== "1"
        ) {
          throw new acp.RequestError(
            -32000,
            "Claude Agent SDK 需要 ANTHROPIC_API_KEY 或官方支持的云提供商配置（Bedrock / Vertex / Foundry）。",
          );
        }
      };

      return {
        ...connection,
        endpoint: {
          ...endpoint,
          async request<T>(
            method: string,
            params?: unknown,
            options?: Parameters<AgentRpcEndpoint["request"]>[2],
          ) {
            requireLogin(method);
            let nextParams = params;
            if (method === "initialize") {
              const init = await endpoint.request<acp.InitializeResponse>(method, params, options);
              needsLogin = Boolean(init.authMethods?.length);
              return {
                ...init,
                agentCapabilities: {
                  ...init.agentCapabilities,
                  sessionCapabilities: {
                    ...init.agentCapabilities?.sessionCapabilities,
                    fork: {},
                  },
                  ...(runtimeId === "codex-native"
                    ? {
                        mcpCapabilities: {
                          ...init.agentCapabilities?.mcpCapabilities,
                          http: true,
                          stdio: true,
                        },
                        auth: { logout: {} },
                      }
                    : {}),
                },
              } as T;
            }
            if (runtimeId === "codex-native" && method === "session/list") {
              nextParams = {
                ...(params && typeof params === "object" ? (params as Record<string, unknown>) : {}),
                modelProviders: [],
                sourceKinds: ["cli", "vscode", "appServer"],
              };
            }
            if (
              runtimeId === "codex-native" &&
              (method === "session/new" || method === "session/load" || method === "session/resume")
            ) {
              const record =
                params && typeof params === "object" ? (params as Record<string, unknown>) : {};
              const existingNative =
                record.nativeOptions && typeof record.nativeOptions === "object"
                  ? (record.nativeOptions as Record<string, unknown>)
                  : null;
              if (existingNative && Object.keys(existingNative).length > 0) {
                nextParams = {
                  ...record,
                  nativeOptions: { ...existingNative },
                };
              }
            }
            return endpoint.request<T>(method, nextParams, options);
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

/**
 * Resolve the complete `AcpRuntimePlugin` (transport, dialect, capabilities,
 * error classifier, quota, spawn hooks) for any built-in or custom agent profile.
 */
export function resolveRuntimePlugin(
  profile: RuntimeAgentProfile,
  effectiveEnv: NodeJS.ProcessEnv = { ...process.env, ...profile.env },
): AcpRuntimePlugin {
  const runtimeId = (profile.runtimeId || profile.id).trim();

  if (runtimeId === "claude-sdk") {
    const base = createClaudeSdkPlugin({
      requireLocalCli: true,
      loadSdk: async () => (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdkModule,
    });
    return {
      ...base,
      transport: base.transport ? withNativePolicy(base.transport, "claude-sdk", effectiveEnv) : undefined,
    };
  }

  if (runtimeId === "codex-native") {
    const base = DEFAULT_RUNTIME_REGISTRY.get("codex-native");
    if (!base) throw new Error("codex-native runtime plugin not found in DEFAULT_RUNTIME_REGISTRY");
    return {
      ...base,
      manifest: profile.builtin
        ? base.manifest
        : { ...base.manifest, command: profile.command, args: [...profile.args] },
      spawn: profile.builtin ? base.spawn : undefined,
      transport: base.transport ? withNativePolicy(base.transport, "codex-native", effectiveEnv) : undefined,
    };
  }

  const builtinPlugin = DEFAULT_RUNTIME_REGISTRY.get(runtimeId);
  if (builtinPlugin) {
    const decoratedPlugin =
      runtimeId === "antigravity-cli" || runtimeId === "agy"
        ? {
            ...builtinPlugin,
            dialect: createEnhancedAntigravityDialect(builtinPlugin.dialect),
          }
        : builtinPlugin;
    if (profile.builtin) return decoratedPlugin;
    // User customized command/args on a known runtime: keep dialect/capabilities/quota,
    // disable dynamic CLI overwrite so the user's exact command executes.
    return {
      ...decoratedPlugin,
      manifest: {
        ...decoratedPlugin.manifest,
        id: profile.id,
        name: profile.title || profile.name,
        description: profile.description || decoratedPlugin.manifest.description,
        command: profile.command,
        args: [...profile.args],
      },
      spawn: decoratedPlugin.spawn
        ? {
            ...decoratedPlugin.spawn,
            resolveCommand: undefined,
          }
        : undefined,
    };
  }

  // Custom or official ACP Registry agent: automatically attach curated dialect & error classifier.
  const bundle = resolveRegistryDialectBundle(runtimeId) ?? resolveRegistryDialectBundle(profile.id);
  const manifest: AcpRuntimeInfo = {
    id: profile.id,
    name: profile.title || profile.name,
    description: profile.description || `Custom ACP runtime (${profile.id})`,
    authHint: profile.authHint || undefined,
    command: profile.command,
    args: [...profile.args],
    requiredEnvKeys: [],
  };

  return {
    id: profile.id,
    manifest,
    ...(bundle?.capabilities ? { capabilities: bundle.capabilities } : {}),
    auth: { probeAuth: emptyAcpAuthPreflight },
    ...(bundle?.spawnEnv
      ? {
          spawn: {
            getSpawnEnv: () => ({ env: { ...bundle.spawnEnv }, envRemove: [] }),
          },
        }
      : {}),
    ...(bundle?.classifyError ? { errors: { classifyError: bundle.classifyError } } : {}),
    ...(bundle?.dialect ? { dialect: bundle.dialect } : {}),
  };
}

/**
 * Compute dialect-aware grouped model variant families (e.g. `claude-sonnet:high`
 * -> family `claude-sonnet` + effort picker `low/medium/high`) from raw session
 * `configOptions` using `plugin.dialect?.modelVariantFamilies`.
 */
export function computeModelVariantGroups(
  plugin: AcpRuntimePlugin,
  rawConfigOptions: unknown,
): ModelVariantGroupView {
  const familiesHelper = plugin.dialect?.modelVariantFamilies;
  if (!familiesHelper) {
    return {
      supported: false,
      configId: null,
      currentRawValue: null,
      currentFamily: null,
      currentEffort: null,
      families: [],
    };
  }

  const parsed = parseAcpConfigOptions(rawConfigOptions);
  const modelOpt = findModelConfigOption(parsed);
  if (!modelOpt || modelOpt.type !== "select" || !Array.isArray(modelOpt.options)) {
    return {
      supported: false,
      configId: modelOpt?.configId ?? null,
      currentRawValue: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : null,
      currentFamily: null,
      currentEffort: null,
      families: [],
    };
  }

  const rawChoices = modelOpt.options.map((opt) => ({
    id: opt.value,
    label: opt.name || opt.value,
    ...(opt.description ? { description: opt.description } : {}),
  }));

  const collapsed = familiesHelper.collapseChoices(rawChoices);
  const currentRawValue = typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : null;
  const families = collapsed.map((fam) => {
    const advertised = familiesHelper.efforts(fam.id, rawChoices);
    return {
      id: fam.id,
      label: fam.label,
      description: fam.description ?? null,
      efforts: advertised?.efforts ?? [],
      defaultEffort: advertised?.defaultEffort ?? null,
    };
  });
  const hasAnyVariantEfforts = families.some((fam) => fam.efforts.length > 0);
  if (collapsed.length === rawChoices.length && !hasAnyVariantEfforts) {
    return {
      supported: false,
      configId: modelOpt.configId,
      currentRawValue,
      currentFamily: null,
      currentEffort: null,
      families: [],
    };
  }
  const split = currentRawValue ? familiesHelper.splitCurrent(currentRawValue, rawChoices) : null;

  return {
    supported: true,
    configId: modelOpt.configId,
    currentRawValue,
    currentFamily: split?.model ?? currentRawValue,
    currentEffort: split?.effort ?? null,
    families,
  };
}

/** Resolve `(family, effort)` back to the concrete ACP model ID via the dialect. */
export function resolveModelVariantSelection(
  plugin: AcpRuntimePlugin,
  rawConfigOptions: unknown,
  family: string,
  effort?: string | null,
): { configId: string; value: string } | null {
  const parsed = parseAcpConfigOptions(rawConfigOptions);
  const modelOpt = findModelConfigOption(parsed);
  if (!modelOpt || modelOpt.type !== "select" || !Array.isArray(modelOpt.options)) return null;

  const familiesHelper = plugin.dialect?.modelVariantFamilies;
  if (!familiesHelper) {
    return { configId: modelOpt.configId, value: family };
  }
  const rawChoices = modelOpt.options.map((opt) => ({
    id: opt.value,
    label: opt.name || opt.value,
    ...(opt.description ? { description: opt.description } : {}),
  }));
  const currentRaw = typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : undefined;
  const resolved = familiesHelper.resolveModelId(family, effort ?? undefined, rawChoices, currentRaw);
  return { configId: modelOpt.configId, value: resolved ?? family };
}

export function customRecordToProfile(record: CustomAgentRecord): RuntimeAgentProfile {
  return {
    id: record.id,
    runtimeId: record.runtimeId?.trim() || record.id,
    name: record.name || record.id,
    title: record.title || record.name || record.id,
    description: record.description ?? "",
    homepage: record.homepage ?? null,
    command: record.command,
    args: [...record.args],
    env: { ...record.env },
    defaultCwd: record.defaultCwd ?? null,
    authHint: record.authHint ?? "",
    installHint: record.installHint ?? "",
    builtin: false,
  };
}

export function profileToCustomRecord(profile: RuntimeAgentProfile): CustomAgentRecord {
  return {
    id: profile.id,
    name: profile.name,
    title: profile.title,
    description: profile.description || null,
    homepage: profile.homepage ?? null,
    runtimeId: profile.runtimeId || null,
    command: profile.command,
    args: [...profile.args],
    env: { ...profile.env },
    defaultCwd: profile.defaultCwd ?? null,
    authHint: profile.authHint || null,
    installHint: profile.installHint || null,
  };
}

/** Parse `ACP_AGENTS_JSON` env overrides (strictly validated; loud warn on corruption). */
export function loadExtraAgentProfilesFromEnv(): RuntimeAgentProfile[] {
  const raw = process.env.ACP_AGENTS_JSON;
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      console.warn("[runtime/catalog] ACP_AGENTS_JSON is not an array; ignoring env override.");
      return [];
    }
    const out: RuntimeAgentProfile[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      const command = typeof rec.command === "string" ? rec.command.trim() : "";
      if (!id || !command) continue;
      const env: Record<string, string> = {};
      if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
        for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
          if (typeof v === "string") env[k] = v;
        }
      }
      out.push({
        id,
        runtimeId: typeof rec.runtimeId === "string" && rec.runtimeId.trim() ? rec.runtimeId.trim() : id,
        name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id,
        title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : id,
        description: typeof rec.description === "string" ? rec.description : "",
        homepage: typeof rec.homepage === "string" ? rec.homepage : null,
        command,
        args: Array.isArray(rec.args) ? rec.args.map(String) : [],
        env,
        defaultCwd: typeof rec.defaultCwd === "string" ? rec.defaultCwd : null,
        authHint: typeof rec.authHint === "string" ? rec.authHint : "",
        installHint: typeof rec.installHint === "string" ? rec.installHint : "",
        builtin: false,
      });
    }
    return out;
  } catch (err) {
    console.warn("[runtime/catalog] Failed to parse ACP_AGENTS_JSON:", err);
    return [];
  }
}

/** Discover locally installed runtimes for our 9 best built-in runtime IDs. */
export async function discoverLocalAgentRuntimes(): Promise<LocalRuntimeDiscoverySnapshot> {
  const bestRuntimeIds = new Set(BUILTIN_AGENT_PROFILES.map((p) => p.runtimeId));
  const snapshot = await discoverLocalRuntimes();
  return {
    checkedAt: snapshot.checkedAt,
    runtimes: snapshot.runtimes.filter((entry) => bestRuntimeIds.has(entry.id)),
  };
}

/** Fetch & resiliently parse the official ACP Registry catalog. */
export async function fetchOfficialRegistryCatalog(
  signal?: AbortSignal,
): Promise<{ ok: true; catalog: AcpRegistryCatalogDocument } | { ok: false; error: string }> {
  try {
    const res = await fetch(OFFICIAL_ACP_REGISTRY_URL, {
      headers: { Accept: "application/json" },
      signal,
    });
    if (!res.ok) {
      return { ok: false, error: `ACP Registry HTTP ${res.status}` };
    }
    const raw: unknown = await res.json();
    return { ok: true, catalog: parseAcpRegistryDocument(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function serializeRuntimeProfile(profile: RuntimeAgentProfile): JsonValue {
  return toStrictJson(profile);
}
