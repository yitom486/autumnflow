import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHost, memoryLinkPair } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { normalizeDurablePromptBlock } from "../../shared/durable-types";
import { buildMentionAttachment } from "../../src/lib/mention";
import { AutumnFlowDurableKernel } from "../../server/durable";
import { RuntimeManager } from "../../server/runtime";
import { StudioChordHost } from "../../server/chord";
import { AgentRuntime, ConversationView, type StudioPrincipal } from "../../shared/contracts";

describe("Prompt block normalization & missing-binary runtime safety", () => {
  const tempDirs: string[] = [];

  const mkTmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-bugfix-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      // A terminating mock process can briefly hold its cwd open on Windows.
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("normalizes pasted image, nested ACP resource (@ mention), and binary resource_link to strict DurablePromptBlock", () => {
    // Regression for Screenshot 1: AcpComposer used to omit `name` on image blocks -> `args/blocks/0/name: missing`
    const img = normalizeDurablePromptBlock(
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { name: "image.png", mimeType: "image/png" },
    );
    expect(img).toEqual({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      name: "image.png",
    });

    // Image with no fallback name must still emit explicit `name: null` (never omit key)
    const anonImg = normalizeDurablePromptBlock({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/jpeg",
    });
    expect(anonImg).toEqual({
      type: "image",
      data: "iVBORw0KGgo=",
      mimeType: "image/jpeg",
      name: null,
    });

    // @ mention builds nested ACP SDK `{ type: "resource", resource: { uri, text, mimeType } }`
    const mentionAtt = buildMentionAttachment({
      repo: "src",
      file: "src/App.tsx",
      mimeType: "text/typescript",
      size: 42,
      text: "export default function App() {}",
      truncated: false,
    });
    const resource = normalizeDurablePromptBlock(mentionAtt.block, {
      name: mentionAtt.name,
      mimeType: mentionAtt.mimeType,
    });
    expect(resource).toEqual({
      type: "resource",
      uri: "file:///src/App.tsx",
      text: "export default function App() {}",
      blob: null,
      mimeType: "text/typescript",
    });

    // Binary attachment with extra `size` and `undefined` mimeType must be cleaned strictly
    const link = normalizeDurablePromptBlock(
      { type: "resource_link", uri: "file:///archive.zip", name: "archive.zip", mimeType: undefined, size: 999 },
      { name: "archive.zip", mimeType: "application/zip" },
    );
    expect(link).toEqual({
      type: "resource_link",
      uri: "file:///archive.zip",
      name: "archive.zip",
      mimeType: "application/zip",
    });
  });

  it("validates image + resource blocks over real Chord RPC and isolates missing-CLI AgentConnect without closing link", async () => {
    const dir = mkTmp();
    const kernel = await AutumnFlowDurableKernel.open({
      dbPath: path.join(dir, "test.sqlite"),
      toolOutputsDir: path.join(dir, "tool-output"),
    });
    const manager = new RuntimeManager(kernel);
    await manager.init();

    const mockScript = path.resolve("tests/fixtures/mock-acp-agent.ts");
    await manager.upsertCustomAgent({
      id: "mock-good",
      name: "mock-good",
      title: "Good Mock",
      description: "Healthy mock ACP agent",
      homepage: null,
      runtimeId: "mock-good",
      command: process.platform === "win32" ? "bun.exe" : "bun",
      args: ["run", mockScript],
      env: {},
      defaultCwd: dir,
      authHint: null,
      installHint: null,
    });
    await manager.upsertCustomAgent({
      id: "mock-missing-bin",
      name: "mock-missing-bin",
      title: "Missing CLI",
      description: "Uninstalled CLI agent",
      homepage: null,
      runtimeId: "mock-missing-bin",
      command: "__autumnflow_definitely_missing_cli_xyz__",
      args: ["acp"],
      env: {},
      defaultCwd: dir,
      authHint: null,
      installHint: "请先安装该测试 CLI",
    });

    const chordHost = await StudioChordHost.start({ kernel, runtimeManager: manager });
    const client = createHost<StudioPrincipal>({ onError: () => {} });
    await client.load([], BACKGROUND_CONTEXT);
    const [linkServer, linkClient] = memoryLinkPair();
    chordHost.acceptLink(linkServer);
    client.connect(linkClient, { principal: { kind: "server" } }, BACKGROUND_CONTEXT);

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    try {
      // 1. Connecting a missing-CLI agent must reject cleanly with install hint and NEVER kill the Chord link.
      const badRef = await client.get(AgentRuntime, { agentId: "mock-missing-bin" }, BACKGROUND_CONTEXT);
      await expect(badRef.connect({ cwd: dir }, BACKGROUND_CONTEXT)).rejects.toThrow(
        /未找到可执行命令.*__autumnflow_definitely_missing_cli_xyz__.*请先安装该测试 CLI/,
      );
      badRef.release();
      expect(uncaught).toHaveLength(0);

      // 2. Chord link stays completely alive: healthy agent connects and accepts image + resource blocks via SendPrompt.
      const goodRef = await client.get(AgentRuntime, { agentId: "mock-good" }, BACKGROUND_CONTEXT);
      const status = await goodRef.connect({ cwd: dir }, BACKGROUND_CONTEXT);
      expect(status.connected).toBe(true);
      goodRef.release();

      const { conversationId } = await manager.createConversation({
        agentId: "mock-good",
        cwd: dir,
        openImmediately: true,
      });

      const convRef = await client.get(ConversationView, { conversationId }, BACKGROUND_CONTEXT);
      const imgBlock = normalizeDurablePromptBlock(
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { name: "image.png", mimeType: "image/png" },
      )!;
      const resBlock = normalizeDurablePromptBlock({
        type: "resource",
        resource: { uri: "file:///README.md", text: "hello", mimeType: "text/markdown" },
      })!;

      const res = await convRef.send(
        {
          requestId: "req-img-1",
          text: "请看这张截图",
          blocks: [imgBlock, resBlock],
          images: [{ src: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png", name: "image.png" }],
          delivery: "auto",
        },
        BACKGROUND_CONTEXT,
      );
      expect(res.outcome).toBe("started");
      await manager.waitForTurn(conversationId);
      convRef.release();
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off("uncaughtException", onUncaught);
      await client.close(BACKGROUND_CONTEXT);
      await chordHost.close();
      await manager.shutdown();
      await kernel.close();
    }
  }, 20000);
});
