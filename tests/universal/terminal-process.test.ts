// @vitest-environment node
import { it, expect } from "vitest";
import { tmpdir } from "node:os";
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
