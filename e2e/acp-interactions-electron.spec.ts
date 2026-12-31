import { test, expect } from "@playwright/test";
import { createHost, webSocketLink, type WebSocketLike } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { WebSocket as NodeWebSocket } from "ws";
import { ConversationList, ConversationView } from "../shared/contracts";
import { launchElectronApp, type LaunchedApp } from "./helpers/launch-electron";
import { TEST_GATEWAY_TOKEN } from "../tests/helpers/gateway-auth";

// Real Electron -> Chord WebSocket -> Durable SQLite -> stdio ACP -> reverse request -> UI response.
// Elicitation uses official SDK v1 methods, independently of security permissions.
test.describe("ACP reverse interactions", () => {
  let launched: LaunchedApp;

  test.beforeEach(async ({}, info) => {
    launched = await launchElectronApp(info.title.includes("expired permission") ? { env: { ACP_PERMISSION_TIMEOUT_MS: "2500" } } : {});
    await launched.app.context().tracing.start({ screenshots: true, snapshots: true });
  });
  test.afterEach(async ({}, info) => {
    if (!launched) return;
    try {
      if (info.status !== info.expectedStatus) {
        await info.attach("failure", { body: await launched.page.screenshot(), contentType: "image/png" });
        await launched.app.context().tracing.stop({ path: info.outputPath("trace.zip") });
      } else await launched.app.context().tracing.stop();
    } finally { await launched.cleanup(); }
  });

  async function send(prompt: string) {
    const input = launched.page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15000 });
    await input.fill(prompt);
    await input.press("Enter");
  }

  for (const [label, optionId] of [["仅允许本次", "once"], ["本会话始终允许", "always"], ["拒绝本次操作", "reject"]]) {
    test(`permission returns ${optionId} to the waiting ACP request`, async () => {
      const { page } = launched;
      await send("E2E_PERMISSION");
      // A pending approval blocks the turn, so it pops up as its own dialog.
      const panel = page.getByRole("dialog", { name: "等待你的选择" });
      await expect(panel.getByText("【安全授权】执行 [execute] E2E 安全操作", { exact: true })).toBeVisible();
      await expect(page.getByText("ACP_PERMISSION_RESULT", { exact: false })).toHaveCount(0);
      await panel.getByRole("button", { name: label, exact: false }).click();
      const result = page.getByText("ACP_PERMISSION_RESULT", { exact: false });
      await expect(result).toContainText(`"optionId":"${optionId}"`);
      await expect(result).toContainText("session=e2e-session-1");
      await expect(panel).toHaveCount(0);
    });
  }

  test("pressing Escape keeps the permission open until explicitly rejected", async () => {
    const { page } = launched;
    await send("E2E_PERMISSION");
    const panel = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeVisible();
    await expect(page.getByText("ACP_PERMISSION_RESULT", { exact: false })).toHaveCount(0);
    await panel.getByRole("button", { name: "拒绝本次操作", exact: true }).click();
    const result = page.getByText("ACP_PERMISSION_RESULT", { exact: false });
    await expect(result).toContainText('"optionId":"reject"');
    await expect(result).toContainText("session=e2e-session-1");
  });

  test("permission submission failure stays nonblocking and allows retry", async () => {
    const { page } = launched;
    let dialogs = 0;
    page.on("dialog", dialog => { dialogs++; void dialog.dismiss(); });

    // Trigger permission first, then force a transient Chord WebSocket drop on the first
    // submission attempt so the RPC rejects without breaking the UI, reconnects, and retries.
    let dropNextClientFrame = false;
    let droppedOnce = false;
    await page.routeWebSocket("**/api/chord*", (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((msg) => {
        if (dropNextClientFrame && !droppedOnce) {
          droppedOnce = true;
          dropNextClientFrame = false;
          ws.close({ code: 1012, reason: "E2E transient chord disconnect" });
          server.close();
          return;
        }
        server.send(msg);
      });
      server.onMessage((msg) => ws.send(msg));
    });
    await page.reload();
    await expect(page.getByRole("button", { name: /Chord 实时同步中/ })).toBeVisible({ timeout: 15000 });

    await send("E2E_PERMISSION");
    const panel = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(panel.getByText("【安全授权】执行 [execute] E2E 安全操作", { exact: true })).toBeVisible({ timeout: 15000 });

    dropNextClientFrame = true;
    await panel.getByRole("button", { name: "仅允许本次", exact: false }).click();
    await expect.poll(() => droppedOnce, { timeout: 10000 }).toBe(true);
    await expect(page.getByRole("button", { name: /Chord 实时同步中/ })).toBeVisible({ timeout: 15000 });
    await expect(panel.getByRole("button", { name: "仅允许本次", exact: false })).toBeEnabled({ timeout: 10000 });

    await page.locator("textarea").first().fill("输入框仍可编辑");
    await expect(page.locator("textarea").first()).toHaveValue("输入框仍可编辑");

    await panel.getByRole("button", { name: "仅允许本次", exact: false }).click();
    await expect(page.getByText("ACP_PERMISSION_RESULT", { exact: false })).toContainText('"optionId":"once"', { timeout: 15000 });
    expect(dialogs).toBe(0);
  });

  test("expired permission disappears without opening a tool group", async () => {
    const { page } = launched;
    await send("E2E_PERMISSION");
    const panel = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(panel.getByText("【安全授权】执行 [execute] E2E 安全操作", { exact: true })).toBeVisible();
    await expect(page.getByText("ACP_PERMISSION_RESULT", { exact: false })).toContainText('"outcome":"cancelled"', { timeout: 10000 });
    await expect(panel).toHaveCount(0);
    await page.locator("textarea").first().fill("超时后仍可输入");
    await expect(page.locator("textarea").first()).toHaveValue("超时后仍可输入");
  });

  test("another session's pending approval does not change this chat's waiting status", async () => {
    const { page, port } = launched;
    await expect(page.locator("textarea").first()).toBeVisible({ timeout: 15000 });

    // Open a second independent conversation via Chord WebSocket client and trigger a pending approval there.
    const host = createHost({ onError: () => {} });
    await host.load([], BACKGROUND_CONTEXT);
    const ws = new NodeWebSocket(`ws://127.0.0.1:${port}/api/chord?token=${encodeURIComponent(TEST_GATEWAY_TOKEN)}`);
    host.connect(webSocketLink(ws as unknown as WebSocketLike), { principal: { kind: "server" } }, BACKGROUND_CONTEXT);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    const listRef = host.hold(ConversationList, {}, BACKGROUND_CONTEXT);
    let otherViewRef: ReturnType<typeof host.hold<typeof ConversationView>> | null = null;
    try {
      const created = await listRef.create(
        { agentId: "e2e-agent", cwd: null, codeMode: false, openImmediately: true },
        BACKGROUND_CONTEXT,
      );
      otherViewRef = host.hold(ConversationView, { conversationId: created.conversationId }, BACKGROUND_CONTEXT);
      await otherViewRef.send(
        { requestId: `e2e-other-${Date.now()}`, text: "E2E_PERMISSION", blocks: [], images: [], delivery: "auto" },
        BACKGROUND_CONTEXT,
      );

      // Wait until the other conversation actually has a pending permission in Durable PendingInteractionsDoc.
      await expect.poll(() => otherViewRef?.interactions.value?.permissions.length ?? 0, { timeout: 15000 }).toBe(1);

      // The current empty chat has no session yet: it must not inherit this approval.
      await expect(page.getByText("【安全授权】执行 [execute] E2E 安全操作", { exact: true })).toHaveCount(0);
      await send("E2E_WAIT_FOR_FIRST_TOKEN");
      await expect(page.locator('[data-from="assistant"]')).toBeVisible({ timeout: 15000 });
      await expect(page.getByText("等待用户确认授权…", { exact: true })).toHaveCount(0);
      await expect(page.getByText("FIRST_TOKEN_WAIT_FINISHED", { exact: false })).toBeVisible({ timeout: 15000 });
      expect(otherViewRef.interactions.value?.permissions.length).toBe(1);
    } finally {
      const perms = otherViewRef?.interactions.value?.permissions ?? [];
      for (const p of perms) {
        await otherViewRef?.respondPermission(
          { permissionId: p.permissionId, outcome: { outcome: "cancelled" } },
          BACKGROUND_CONTEXT,
        ).catch(() => {});
      }
      otherViewRef?.release();
      listRef.release();
      ws.close();
    }
  });

  test("schema form returns selected string and typed integer to the original request", async () => {
    const { page } = launched;
    await send("E2E_ELICITATION");
    await expect(page.getByLabel("部署环境", { exact: false })).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("ACP_ELICITATION_RESULT", { exact: false })).toHaveCount(0);
    await page.getByLabel("部署环境", { exact: false }).selectOption("staging");
    await page.getByLabel("副本数量", { exact: false }).fill("3");
    await expect(page.getByText("ACP_ELICITATION_RESULT", { exact: false })).toHaveCount(0);
    await page.getByRole("button", { name: "确认提交", exact: false }).click();
    const result = page.getByText("ACP_ELICITATION_RESULT", { exact: false });
    await expect(result).toContainText('"environment":"staging"');
    await expect(result).toContainText('"replicas":3');
    await expect(result).toContainText("session=e2e-session-1");
    await expect(page.getByRole("button", { name: "确认提交", exact: false })).toHaveCount(0);
  });

  for (const [label, action] of [["拒绝", "decline"], ["取消", "cancel"]]) test(`form ${label} returns ${action}`, async () => {
    const { page } = launched;
    await send("E2E_ELICITATION");
    await expect(page.getByLabel("部署环境", { exact: false })).toBeVisible({ timeout: 15000 });
    await page.getByRole("button", { name: label, exact: true }).click();
    const result = page.getByText("ACP_ELICITATION_RESULT", { exact: false });
    await expect(result).toContainText(`"action":"${action}"`);
    await expect(result).toContainText("session=e2e-session-1");
  });

  test("URL consent returns accept and completion after chat closes clears the waiting card", async ({}, info) => {
    const { page } = launched;
    await page.evaluate(() => { window.__openedUrls! = []; window.open = ((url: string) => { window.__openedUrls!.push(url); return null; }) as typeof window.open; });
    await send("E2E_URL_ELICITATION");
    await expect(page.getByText("https://accounts.example.org/connect", { exact: true })).toBeVisible({ timeout: 15000 });
    expect(await page.evaluate(() => window.__openedUrls!)).toEqual([]);
    await info.attach("url-consent", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "同意并在浏览器中打开", exact: true }).click();
    await expect(page.getByText("ACP_URL_RESULT", { exact: false })).toContainText('"action":"accept"');
    await expect(page.getByText("已同意打开，等待外部流程完成…", { exact: true })).toBeVisible();
    await expect(page.getByText("已同意打开，等待外部流程完成…", { exact: true })).toHaveCount(0, { timeout: 10000 });
    expect(await page.evaluate(() => window.__openedUrls!)).toEqual(["https://accounts.example.org/connect"]);
  });
});
