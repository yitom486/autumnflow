// @vitest-environment node
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  LazyMcpManager,
  type LazyMcpConnectionHandle,
} from "../../server/universal/mcp-lazy-manager";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tools = [{ name: "read", description: "Synthetic read-only fixture", inputSchema: { type: "object" } }];

for (const operation of ["callTool", "listTools"] as const) {
  describe(`lazy MCP ownership after ${operation} failure`, () => {
    it("does not evict the replacement handle when a retired handle fails late", async () => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-lazy-mcp-ownership-"));
      vi.stubEnv("AUTUMNFLOW_HOME", path.join(dir, "app-home"));
      const writeConfig = (suffix: string) => fsp.writeFile(path.join(dir, "mcp.json"), JSON.stringify({
        mcpServers: { fixture: { type: "http", url: `https://example.invalid/${suffix}`, lazy: true } },
      }));
      const entered = deferred<void>();
      const fail = deferred<never>();
      const connects: string[] = [];
      const closes: string[] = [];
      const calls: string[] = [];
      const manager = new LazyMcpManager({
        resourcesDir: () => dir,
        idleTtlMs: 0,
        sweepIntervalMs: 0,
        connectFactory: async (entry): Promise<LazyMcpConnectionHandle> => {
          const id = "url" in entry && entry.url.endsWith("/a") ? "A" : "B";
          connects.push(id);
          const gate = async () => { entered.resolve(); return fail.promise; };
          return {
            listTools: async () => id === "A" && operation === "listTools" ? gate() : tools,
            callTool: async () => {
              calls.push(id);
              if (id === "A" && operation === "callTool") return gate();
              return { content: [{ type: "text", text: id }] };
            },
            close: async () => { closes.push(id); },
          };
        },
      });
      try {
        await writeConfig("a");
        const pending = (operation === "callTool" ? manager.callTool("fixture", "read") : manager.inspectServer("fixture"))
          .then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error }));
        await entered.promise;
        await writeConfig("b");
        expect((await manager.inspectServer("fixture")).tools).toEqual(tools);
        expect(connects).toEqual(["A", "B"]);
        expect(closes).toEqual(["A"]);
        fail.reject(new Error("synthetic late failure from A"));
        const failed = await pending;
        expect(failed.ok).toBe(false);
        if (!failed.ok) expect(String(failed.error)).toContain("synthetic late failure from A");
        expect(closes).toEqual(["A"]);
        expect((await manager.listServers())[0]?.status).toBe("running");
        expect((await manager.callTool("fixture", "read")).content).toEqual([{ type: "text", text: "B" }]);
        expect(connects).toEqual(["A", "B"]);
        expect(calls).toEqual(operation === "callTool" ? ["A", "B"] : ["B"]);
        expect(await manager.stopServer("fixture")).toBe(true);
        expect(closes).toEqual(["A", "B"]);
      } finally {
        await manager.disposeAll();
        vi.unstubAllEnvs();
        await fsp.rm(dir, { recursive: true, force: true });
      }
    });
  });
}
