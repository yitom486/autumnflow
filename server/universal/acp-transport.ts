import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { AcpPromptContentBlock, AppError, Result } from "@yitom/acp-client";
import {
  AcpClientEngine, createDefaultAcpPorts, getRuntimePlugin,
  type AgentTransportPort, type ManagedAgentProcess,
} from "@yitom/acp-client/plugin";
import { clientCapabilities, sdkValue, type AgentConnectionRpc } from "./acp-sdk";
import { createStudioAcpTransport } from "./acp-host-transport";
import { nativeCodexHome, nativeRuntime, withNativePolicy } from "./native-agent-transport";
import { resolveAppHome } from "./app-paths";
import { studioRuntimeId } from "./studio-agent-resources";
import { findHeadlessLauncher, isRuntimeBinary, whichCommand } from "./platform/spawn";
import type { AgentProfile } from "./types";

/** User interaction and workspace-scoped host operations supplied to the SDK. */
export interface AcpClientHandlers {
  requestPermission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse>;
  readTextFile(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse>;
  writeTextFile(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse>;
  createTerminal(params: acp.CreateTerminalRequest): Promise<acp.CreateTerminalResponse>;
  terminalOutput(params: acp.TerminalOutputRequest): acp.TerminalOutputResponse;
  terminalRelease(params: acp.ReleaseTerminalRequest): Record<string, never>;
  terminalWaitForExit(params: acp.WaitForTerminalExitRequest): Promise<acp.WaitForTerminalExitResponse>;
  terminalKill(params: acp.KillTerminalRequest): Record<string, never>;
  createElicitation(params: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse>;
  sessionUpdate(params: acp.SessionNotification): void;
  elicitationComplete(params: acp.CompleteElicitationNotification): void;
}

export interface AcpTransportHooks {
  prepareEnv?: (ctx: { cwd: string; resolvedCommand: string; env: Record<string, string> }) =>
    Promise<Record<string, string | undefined> | void> | Record<string, string | undefined> | void;
  terminalAuthAvailable?: (resolvedCommand: string) => boolean;
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  onInitialized?: (init: acp.InitializeResponse) => void;
}

function unwrap<T>(result: Result<T, AppError>): T {
  if (result.ok) return result.value;
  const { error } = result;
  const rpcCode = error.rpcCode ?? (error.code === "UNAUTHORIZED" ? -32000
    : error.code === "INVALID_ARGUMENT" ? -32602
    : error.code === "ACP_UNSUPPORTED" ? -32601
    : error.code === "CANCELLED" ? -32800 : undefined);
  if (rpcCode !== undefined) throw new acp.RequestError(rpcCode, error.message);
  throw new Error(error.message);
}

function sdkConnection(client: AcpClientEngine): AgentConnectionRpc {
  return {
    agent: {
      async request<T>(method: string, params?: unknown) {
        if (method === acp.methods.agent.session.prompt) {
          const { sessionId, prompt } = params as acp.PromptRequest;
          return unwrap(await client.promptSession(sessionId, "", { blocks: prompt as AcpPromptContentBlock[] })) as T;
        }
        return unwrap(await client.requestAgent(method, params)) as T;
      },
      async notify(method: string, params?: unknown) {
        if (method !== acp.methods.agent.session.cancel) throw acp.RequestError.methodNotFound(method);
        unwrap(await client.cancelSession((params as acp.CancelNotification).sessionId));
      },
    },
  };
}

/** Adds the existing Studio handshake capabilities to the SDK's initialize request. */
function studioCapabilities(transport: AgentTransportPort, terminalAuth: boolean): AgentTransportPort {
  return {
    ...transport,
    connect(input) {
      const connection = transport.connect(input);
      const { endpoint } = connection;
      return { ...connection, endpoint: {
        ...endpoint,
        request: (method, params, options) => {
          if (method === acp.methods.agent.initialize) {
            const init = params as acp.InitializeRequest;
            params = {
              ...init,
              clientCapabilities: { ...init.clientCapabilities, ...clientCapabilities, auth: { terminal: terminalAuth } },
            };
          }
          return endpoint.request(method, params, options);
        },
      } };
    },
  };
}

function childRunning(child: ChildProcess): boolean {
  return child.pid !== undefined && child.exitCode === null && child.signalCode === null;
}

function quoteBatchArgument(arg: string): string {
  return /[\s"]/.test(arg) || !arg ? `"${arg.replace(/"/g, '""')}"` : arg;
}

/** Owns the application's connection identity. acp-client owns the Agent lifecycle. */
export class AcpTransport {
  private client: AcpClientEngine | null = null;
  private processHandle: ManagedAgentProcess | null = null;
  private conn: AgentConnectionRpc | null = null;
  private executable: string | null = null;
  private initResult: acp.InitializeResponse | null = null;
  private startedAtIso: string | null = null;
  private lastErrorText: string | null = null;
  private stderrTail: string[] = [];
  private connectInFlight: Promise<acp.InitializeResponse> | null = null;
  private generation = 0;

  constructor(private readonly profileOf: () => AgentProfile, private readonly hooks: AcpTransportHooks = {}) {}

  get profile(): AgentProfile { return this.profileOf(); }
  get connected(): boolean { return this.client?.isConnected === true && !!this.conn; }
  get resolvedExecutable(): string | null { return this.executable; }
  get pid(): number | null { return this.processHandle?.pid ?? null; }
  get init(): acp.InitializeResponse | null { return this.initResult; }
  get startedAt(): string | null { return this.startedAtIso; }
  get lastError(): string | null { return this.lastErrorText; }
  get stderrTailLines(): string[] { return this.stderrTail; }
  setError(message: string | null): void { this.lastErrorText = message; }
  connectionOrNull(): AgentConnectionRpc | null { return this.connected ? this.conn : null; }

  ensureConnection(): AgentConnectionRpc {
    const conn = this.connectionOrNull();
    if (!conn) throw new Error(`Agent ${this.profile.id} is not connected`);
    return conn;
  }

  /** Concurrent callers share the SDK connect operation. */
  async connect(handlers: AcpClientHandlers): Promise<acp.InitializeResponse> {
    if (this.connected && this.initResult) return this.initResult;
    if (this.connectInFlight) return this.connectInFlight;

    const generation = ++this.generation;
    this.connectInFlight = this.start(handlers, generation).catch(async error => {
      if (generation === this.generation) {
        this.lastErrorText = [error instanceof Error ? error.message : String(error), ...this.stderrTail.slice(-3)].join(" | ");
        await this.shutdown();
      }
      throw error;
    }).finally(() => { this.connectInFlight = null; });
    return this.connectInFlight;
  }

  async stop(): Promise<boolean> {
    ++this.generation;
    return this.shutdown();
  }

  /** Retain Studio resource snapshots until the SDK-owned child has exited. */
  private async shutdown(): Promise<boolean> {
    const client = this.client;
    this.client = this.conn = this.initResult = null;
    this.executable = this.startedAtIso = null;
    const handle = this.processHandle;
    const child = handle?.rawHandle as ChildProcess | undefined;
    await client?.disconnect();
    if (child && childRunning(child)) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); child.removeListener("close", done); resolve(); };
        const timer = setTimeout(done, 2000);
        child.once("close", done);
        if (!childRunning(child)) done();
      });
    }
    const gone = !child || !childRunning(child);
    if (gone && this.processHandle === handle) this.processHandle = null;
    return gone;
  }

  private async start(host: AcpClientHandlers, generation: number): Promise<acp.InitializeResponse> {
    if (!await this.shutdown()) throw new Error("Previous Agent process is still shutting down");
    if (generation !== this.generation) throw new Error("Agent connection cancelled");
    this.lastErrorText = null;
    this.stderrTail = [];
    const profile = this.profile;
    const installedRuntime = nativeRuntime(profile);
    const installed = installedRuntime?.manifest.command === profile.command
      ? installedRuntime.spawn?.resolveCommand?.()?.command : undefined;
    const executable = whichCommand(installed ?? profile.command);
    if (!executable) throw new Error(`命令 '${profile.command}' 不在 PATH 中。${profile.installHint ?? ""}`.trim());

    const cwd = profile.defaultCwd && existsSync(profile.defaultCwd) ? profile.defaultCwd : process.cwd();
    const env = { ...process.env, ...profile.env } as Record<string, string>;
    env.NO_PROXY ||= "localhost,127.0.0.1,::1";
    env.no_proxy ||= env.NO_PROXY;
    if (profile.runtimeId === "codex-native") {
      const home = nativeCodexHome(env);
      if (home) env.CODEX_HOME = home;
    }
    Object.assign(env, await this.hooks.prepareEnv?.({ cwd, resolvedCommand: executable, env }));
    if (generation !== this.generation) throw new Error("Agent connection cancelled");

    const runtime = nativeRuntime(profile, executable) ?? getRuntimePlugin(studioRuntimeId(profile.id));
    const transport = profile.runtimeId && runtime.transport
      ? withNativePolicy(runtime.transport, profile.runtimeId, env)
      : studioCapabilities(createStudioAcpTransport(host), this.hooks.terminalAuthAvailable?.(executable) ?? false);
    const ports = createDefaultAcpPorts();
    const launcher = ports.processLauncher;
    const client = new AcpClientEngine({
      runtime: {
        ...runtime,
        manifest: { ...runtime.manifest, command: executable, args: profile.args ?? [] },
        spawn: { ...runtime.spawn, resolveCommand: undefined },
        transport,
      },
      workspaceRoot: cwd,
      env,
      dataDir: resolveAppHome(),
      clientInfo: { name: "autumnflow-universal", version: "1.0.0" },
      hostCapabilities: { readTextFile: true, writeTextFile: true, terminal: true, elicitation: { form: true, url: true } },
      callbacks: {
        onSessionUpdate: params => host.sessionUpdate(params as unknown as acp.SessionNotification),
        onPermissionRequest: async ({ sessionId, params, signal }) => {
          if (!sessionId) return { outcome: "cancelled" };
          const request = sdkValue<acp.RequestPermissionRequest>("RequestPermissionRequest", {
            ...params, sessionId,
          });
          return (await host.requestPermission(request, signal)).outcome;
        },
        onElicitationRequest: async ({ sessionId, mode, message, params, signal }) => {
          const request = sdkValue<acp.CreateElicitationRequest>("CreateElicitationRequest", { ...params, mode, message, sessionId });
          const response = await host.createElicitation(request, signal);
          if (acp.CreateElicitationResponse.isAccept(response)) return { action: "accept", content: response.content, _meta: response._meta };
          if (acp.CreateElicitationResponse.isDecline(response)) return { action: "decline" };
          return { action: "cancel" };
        },
        onElicitationComplete: params => host.elicitationComplete(params),
        onStderrLine: (line) => {
          this.stderrTail.push(line);
          if (this.stderrTail.length > 50) this.stderrTail.shift();
        },
      },
    }, {
      ...ports,
      // Studio already supplies its process environment, including proxy variables.
      proxyStore: { ...ports.proxyStore, buildSpawnEnv: () => ({ env: {}, envRemove: [] }) },
      processLauncher: {
        ...launcher,
        launch: request => {
          const command = request.runtime.command;
          const shim = process.platform === "win32" && !isRuntimeBinary(command) ? findHeadlessLauncher() : null;
          const launchRuntime = shim && shim !== command && /\.(exe|cmd|bat)$/i.test(command)
            ? { ...request.runtime, command: shim, args: [command, ...request.runtime.args] }
            : process.platform === "win32" && /\.(cmd|bat)$/i.test(command)
              ? { ...request.runtime, command: quoteBatchArgument(command), args: request.runtime.args.map(quoteBatchArgument) }
              : request.runtime;
          const handle = launcher.launch({ ...request, runtime: launchRuntime, onExit: (code, signal) => {
            if (generation === this.generation) {
              this.hooks.onExit?.(code, signal as NodeJS.Signals | null);
              if (code !== 0 || signal) this.lastErrorText = this.stderrTail.at(-1) || `Agent exited (${signal || code})`;
            }
            request.onExit?.(code, signal);
          } });
          const child = handle.rawHandle as ChildProcess;
          child.on("error", error => {
            if (generation === this.generation) this.lastErrorText = error.message;
          });
          this.processHandle = handle;
          return handle;
        },
      },
    });
    this.client = client;
    this.executable = executable;
    this.startedAtIso = new Date().toISOString();

    const { init } = unwrap(await client.connect());
    if (generation !== this.generation) throw new Error("Agent connection cancelled");
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error(`Unsupported ACP protocol version: ${init.protocolVersion}`);
    this.initResult = init as unknown as acp.InitializeResponse;
    this.conn = sdkConnection(client);
    this.hooks.onInitialized?.(this.initResult);
    return this.initResult;
  }
}
