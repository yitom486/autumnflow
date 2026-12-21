// @vitest-environment node
import { it, expect, vi } from "vitest";
import { tmpdir } from "node:os";
import type { TerminalResult } from "../../shared/terminal-context";
import { existsSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { terminalUsesDirectory } from "../../server/universal/http/terminal";
import { authedRequest } from "../helpers/gateway-auth";
import { handleUniversal } from "../../server/universal/routes";
import { createPtySession, endPtySession, destroyPtySession, isPtyAvailable } from "../../server/universal/pty";
const post = (route: string, body: object) =>
  handleUniversal(
    authedRequest("http://localhost/api/universal/terminal/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
it.skipIf(process.platform === "win32")("cancels a one-shot command and closes its output stream", async () => {
  const id = "test-stop";
  const result = await post("exec", { id, cwd: tmpdir(), command: "echo ready && sleep 20" });
  const reader = result!.body!.getReader();
  const decode = new TextDecoder();
  expect(decode.decode((await reader.read()).value)).toContain("ready");
  expect((await post("cancel", { id }))?.status).toBe(200);
  expect(decode.decode((await reader.read()).value)).toContain("已取消");
  expect((await reader.read()).done).toBe(true);
});
it.skipIf(!isPtyAvailable() || process.platform !== "linux")(
  "terminates a native PTY shell and waits for the exit event",
  async () => {
    const id = "pty-native-test";
    const session = createPtySession(id, tmpdir(), { cols: 80, rows: 24 }, null, {
      command: "/bin/sh",
      args: ["-i"],
      env: process.env,
    });
    try {
      const ready = Promise.withResolvers<void>();
      session.onData((data) => {
        if (data.includes("ready")) ready.resolve();
      });
      session.write("echo ready\r");
      await ready.promise;
      expect(await endPtySession(id)).toBe(true);
      expect(session.exited).toBe(true);
    } finally {
      destroyPtySession(id);
    }
  },
);

it.skipIf(!isPtyAvailable() || process.platform !== "linux")(
  "resumes the same PTY and delivers output produced while disconnected only once",
  async () => {
    const { createServer } = await import("node:http");
    const { EventEmitter } = await import("node:events");
    const { WebSocket } = await import("ws");
    const { attachPtyUpgrade, PTY_PATH, ptyGraceIds, getPtySession } = await import("../../server/universal/pty");
    const { TEST_GATEWAY_TOKEN } = await import("../helpers/gateway-auth");
    const id = "pty-resume-test";
    const server = createServer();
    await attachPtyUpgrade(server);
    server.listen(0, "127.0.0.1");
    await EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("expected loopback port");
    const dir = mkdtempSync(join(tmpdir(), "terminal-cwd-"));
    const query = new URLSearchParams({ ptyId: id, cwd: tmpdir(), token: TEST_GATEWAY_TOKEN, trackCwd: "1" });
    let output = "";
    let cwd = "";
    const connect = () => {
      output = "";
      cwd = "";
      const ws = new WebSocket(`ws://127.0.0.1:${address.port}${PTY_PATH}?${query}`);
      ws.on("message", (data, binary) => {
        if (binary) cwd = data.toString();
        else output += data.toString();
      });
      return ws;
    };
    createPtySession(id, tmpdir(), { cols: 80, rows: 24 }, null, {
      command: "/bin/sh",
      args: ["-i"],
      env: process.env,
    });
    let socket = connect();
    try {
      await EventEmitter.once(socket, "open");
      const session = getPtySession(id)!;
      expect(await terminalUsesDirectory(dir)).toBe(false);
      socket.send(`cd '${dir.replaceAll("'", "'\\''")}'\r`);
      await expect.poll(() => cwd).toBe(dir);
      socket.close();
      await expect.poll(() => ptyGraceIds()).toContain(id);
      expect(await terminalUsesDirectory(dir)).toBe(true);
      let detached = "";
      session.onData((data) => {
        detached += data;
      });
      session.write("echo offline'-'output\r");
      await expect.poll(() => detached, { timeout: 5000 }).toContain("offline-output");
      socket = connect();
      await expect.poll(() => output).toContain("已续接会话");
      await expect.poll(() => cwd).toBe(dir);
      expect(output.match(/offline-output/g)).toHaveLength(1);
      expect(getPtySession(id)).toBe(session);
      socket.close();
      await expect.poll(() => ptyGraceIds()).toContain(id);
      socket = connect();
      await expect.poll(() => output).toContain("已续接会话");
      expect(output).not.toContain("offline-output");
    } finally {
      socket.terminate();
      destroyPtySession(id);
      server.close();
      rmdirSync(dir);
    }
  },
);

for (const shell of ["bash", "zsh"]) {
  it.skipIf(!isPtyAvailable() || process.platform !== "linux" || (!process.env.CI && !existsSync("/bin/" + shell)))(
    "shares " + shell + " PTY metadata and only the approved command result with its MCP conversation",
    async () => {
      const { createServer } = await import("node:http");
      const { EventEmitter } = await import("node:events");
      const { WebSocket } = await import("ws");
      const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
      const { attachPtyUpgrade, PTY_PATH } = await import("../../server/universal/pty");
      const { startMcpUiServer, stopMcpUiServer } = await import("../../server/universal/mcp-ui-server");
      const { prepareTerminalAccess, revokeTerminalAccess } = await import("../../server/universal/terminal-access");
      const { TEST_GATEWAY_TOKEN } = await import("../helpers/gateway-auth");
      const server = createServer();
      await attachPtyUpgrade(server);
      server.listen(0, "127.0.0.1");
      await EventEmitter.once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const { connectTerminalRelay, attachTerminalRelay } = await import("../../server/daemon/terminal-relay");
      const detach = await attachTerminalRelay(server);
      const connected = EventEmitter.once(server, "upgrade");
      const stop = await connectTerminalRelay("ws://127.0.0.1:" + address.port, TEST_GATEWAY_TOKEN);
      await connected;
      const home = mkdtempSync(join(tmpdir(), "terminal-profile-"));
      // Ubuntu's system zshrc can ask for a one-key response to a completion
      // audit before it reads the fixture. Leave host completion out of this PTY.
      if (shell === "zsh") writeFileSync(join(home, ".zshenv"), "skip_global_compinit=1\n");
      writeFileSync(join(home, "." + shell + "rc"), 'export PROFILE_TEST=loaded\n');
      vi.stubEnv("HOME", home);
      vi.stubEnv("ZDOTDIR", home);
      vi.stubEnv("ACP_TERMINAL_SHELL", "/bin/" + shell);
      const id = "pty-status-test";
      const query = new URLSearchParams({ ptyId: id, cwd: tmpdir(), token: TEST_GATEWAY_TOKEN, trackCwd: "status" });
      const socket = new WebSocket(`ws://127.0.0.1:${address.port}${PTY_PATH}?${query}`);
      let promptReady = false;
      let startup = "";
      const results: TerminalResult[] = [];
      socket.on("message", (data, binary) => {
        if (!binary) {
          if (!promptReady) startup = (startup + data.toString()).slice(-500);
          return;
        }
        const frame = JSON.parse(data.toString());
        if (frame.type === "shell-status" && frame.commandRunning === false) promptReady = true;
        if (frame.type === "terminal-result") results.push(frame.result);
      });
      const clients: InstanceType<typeof Client>[] = [];
      try {
        await EventEmitter.once(socket, "open");
        const { url } = await startMcpUiServer(0);
        const connect = async (conversation: number) => {
          const { header, bind } = prepareTerminalAccess();
          bind(conversation);
          const client = new Client({ name: "terminal-test", version: "1" });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(new URL(url), {
            requestInit: { headers: { [header.name]: header.value } },
          }));
          return (resultId?: string) => client.callTool(resultId
            ? { name: "read_terminal_result", arguments: { resultId } }
            : { name: "list_session_terminals", arguments: {} });
        };
        const a = await connect(41);
        const b = await connect(42);
        const empty = { content: [{ type: "text", text: '{"terminals":[]}' }] };
        expect(await a()).toMatchObject(empty);
        socket.send(Buffer.from(JSON.stringify({ conversationId: 41, title: "Build" })));
        // A successful WebSocket upgrade can precede .zshrc and line editor initialization.
        await expect.poll(() => promptReady ? "ready" : startup, { timeout: 5000 }).toBe("ready");
        socket.send('echo PRIVATE_OUTPUT_$PROFILE_TEST >&2; (exit 7)\r');
        await expect.poll(() => results.length, { timeout: 5000 }).toBe(1);
        const [result] = results;
        expect(result.exitCode).toBe(7);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
        expect(result.output.trim()).toBe("PRIVATE_OUTPUT_loaded");
        const [visible, hidden] = await Promise.all([a(), b()]);
        expect(JSON.stringify(visible)).not.toContain("PRIVATE_OUTPUT");
        expect(JSON.stringify(visible)).toContain("Build");
        expect(JSON.stringify(visible)).not.toContain(result.id);
        expect(hidden).toMatchObject(empty);
        expect(await a(result.id)).toMatchObject({ isError: true });
        const grant = Buffer.from(JSON.stringify({ conversationId: 41, title: "Build", resultId: result.id }));
        socket.send(grant);
        await expect.poll(async () => JSON.stringify(await a())).toContain(result.id);
        expect(JSON.stringify(await a(result.id))).toContain("PRIVATE_OUTPUT_loaded");
        expect(await b(result.id)).toMatchObject({ isError: true });
        socket.send(Buffer.from(JSON.stringify({ conversationId: 41, title: "Build" })));
        await expect.poll(() => a(result.id)).toMatchObject({ isError: true });
        socket.send(grant);
        socket.send("printf next\r");
        await expect.poll(() => results.length).toBe(2);
        expect(results[1].exitCode).toBe(0);
        expect(results[1].output.trim()).toBe("next");
        expect(await a(result.id)).toMatchObject({ isError: true });
        expect(await a(results[1].id)).toMatchObject({ isError: true });
        socket.send(Buffer.from("{}"));
        await expect.poll(() => a()).toMatchObject(empty);
        revokeTerminalAccess(41);
        expect(await a()).toMatchObject({ isError: true });
      } finally {
        stop();
        detach();
        socket.terminate();
        destroyPtySession(id);
        server.close();
        vi.unstubAllEnvs();
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        await Promise.all(clients.map((client) => client.close()));
        revokeTerminalAccess(41);
        revokeTerminalAccess(42);
        await stopMcpUiServer();
      }
    },
  );
}
