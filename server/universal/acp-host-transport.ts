import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { methods } from "@agentclientprotocol/sdk";
import {
  closeAcpSessions,
  connectSdkClient,
  createSdkRequestActivityController,
  registerAcpClientHandlers,
  sdkRequest,
  sdkRequestWithActivity,
  type AgentTransportPort,
} from "@yitom/acp-client/internal";
import type { AcpClientHandlers } from "./acp-transport";

/** ACP stdio via the SDK, with AutumnFlow's session-scoped host operations. */
export function createStudioAcpTransport(host: AcpClientHandlers): AgentTransportPort {
  return {
    connect({ process, handlers, runtimeId, clientInfo }) {
      const child = process.rawHandle as ChildProcessWithoutNullStreams;
      const { connection, streamHandle } = connectSdkClient(child, app => {
        // ACP dispatches the first registered handler for each method. Register
        // host-owned routing before the SDK defaults so session IDs stay intact.
        app
          .onRequest(methods.client.fs.readTextFile, ctx => host.readTextFile(ctx.params))
          .onRequest(methods.client.fs.writeTextFile, ctx => host.writeTextFile(ctx.params))
          .onRequest(methods.client.terminal.create, ctx => host.createTerminal(ctx.params))
          .onRequest(methods.client.terminal.output, ctx => host.terminalOutput(ctx.params))
          .onRequest(methods.client.terminal.release, ctx => host.terminalRelease(ctx.params))
          .onRequest(methods.client.terminal.waitForExit, ctx => host.terminalWaitForExit(ctx.params))
          .onRequest(methods.client.terminal.kill, ctx => host.terminalKill(ctx.params));

        // The SDK's generic host ports do not pass the requesting session ID
        // for file writes and terminal access. Deny if a default ever runs.
        const unscoped = () => { throw new Error("Session-scoped host operation required"); };
        registerAcpClientHandlers(app, {
          ...handlers,
          fs: { readTextFile: unscoped, writeTextFile: unscoped },
          terminals: {
            create: unscoped, getOutput: unscoped, waitForExit: unscoped,
            kill: unscoped, release: unscoped, releaseAll: () => {},
          },
        });
      }, runtimeId, clientInfo, {
        maxLineBytes: handlers.maxLineBytes,
        onOtherLine: handlers.onDiagnosticLine,
        onOversizedLine: handlers.onOversizedLine,
      });

      return {
        endpoint: {
          request: <T>(method: string, params?: unknown, options?: { timeoutMs?: number; cancellationSignal?: AbortSignal }) =>
            options?.cancellationSignal
              ? connection.agent.request<T, unknown>(method, params, { cancellationSignal: options.cancellationSignal })
              : sdkRequest<T, unknown>(connection.agent, method, params, options?.timeoutMs),
          requestWithActivity: (method, params, options) => sdkRequestWithActivity(connection.agent, method, params, options),
          notify: (method, params) => connection.agent.notify(method, params),
          closeSessions: (ids, timeout) => closeAcpSessions(connection.agent, ids, timeout),
          createActivityController: createSdkRequestActivityController,
        },
        close: () => { connection.close(); streamHandle.dispose(); },
      };
    },
  };
}
