import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchWebStack, type LaunchedWebStack } from "./helpers/launch-web-stack";

test.describe("AutumnFlow full-stack web E2E (Chromium + Gateway + Chord Daemon + SQLite + Mock ACP)", () => {
  let stack: LaunchedWebStack;

  test.beforeEach(async () => {
    stack = await launchWebStack({ defaultAgentId: "mock-alpha" });
  });

  test.afterEach(async () => {
    if (!stack) return;
    const errors = [...stack.pageErrors];
    const serverErrors = [...stack.http5xx];
    await stack.cleanup();
    expect(errors, `Unexpected browser pageerror(s): ${errors.map((e) => e.message).join("; ")}`).toEqual([]);
    expect(serverErrors, `Unexpected 5xx responses: ${JSON.stringify(serverErrors)}`).toEqual([]);
  });

  test("keeps mid-turn steering visible during long replies and across reload", async () => {
    const { page } = stack;
    await page.getByTestId("welcome-runtime-picker").locator('[data-runtime-id="mock-native"]').click();
    const input = page.locator("textarea").first();
    await input.fill("trigger_steer");
    await input.press("Enter");
    await expect(page.getByText("Paragraph 42")).toBeVisible({ timeout: 12000 });

    const steer = page.getByRole("button", { name: "插话", exact: true });
    await input.fill("keep the original");
    await steer.click();
    const receipt = page.getByTestId("steer-receipt").filter({ hasText: "keep the original" });
    await expect(receipt).toContainText("正在插话");
    await expect(receipt).toBeInViewport();
    await expect(receipt).toContainText("已送达本轮");
    const bubbles = page.locator('[data-from="user"]').filter({ hasText: "本轮插话" });
    await expect(bubbles).toHaveCount(1);
    await receipt.getByRole("button", { name: "查看原消息" }).click();
    await expect(bubbles.first()).toBeInViewport();

    const sidebar = page.locator("aside").first();
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await expect(page.getByTestId("steer-receipt")).toHaveCount(0);
    await sidebar.getByTitle("绑定运行时：Native Fixture").click();
    await expect(receipt).toBeInViewport();
    await page.reload();
    await expect(receipt).toBeInViewport({ timeout: 12000 });
    await expect(receipt).toContainText("已送达本轮");
    await receipt.getByLabel("关闭插话回执").click();
    await expect(receipt).toBeHidden();
    await expect(bubbles).toHaveCount(1);

    await input.fill("reject-me");
    await steer.click();
    await expect(page.getByTestId("steer-receipt").filter({ hasText: "未确认" })).toBeInViewport();
    await expect(input).toHaveValue("reject-me");
    await expect(page.getByTestId("steer-receipt")).toContainText("Steer rejected");
    await input.fill("finish-turn");
    await input.press("Enter");
    await page.getByRole("button", { name: "立即插话: finish-turn" }).click();
    const queuedReceipt = page.getByTestId("steer-receipt").filter({ hasText: "finish-turn" });
    await expect(queuedReceipt).toContainText("正在插话");
    await expect(queuedReceipt).toContainText("已送达本轮");
    await expect(bubbles).toHaveCount(2);
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await page.reload();
    await expect(bubbles).toHaveText([/keep the original/, /finish-turn/], { timeout: 12000 });
    await expect(page.getByTestId("steer-receipt")).toHaveCount(0);
  });

  test("returns to the same paragraph after switching conversations and resizing the workspace", async () => {
    const { page } = stack;
    await page.getByTestId("welcome-runtime-picker").locator('[data-runtime-id="mock-native"]').click();
    const input = page.locator("textarea").first();
    await input.fill("trigger_steer_reflow");
    await input.press("Enter");
    const viewport = page.getByLabel("会话消息", { exact: true });
    const paragraph = viewport.locator("p").filter({ hasText: /^Paragraph 18 / });
    await expect(viewport.getByText(/^Paragraph 42 /)).toBeInViewport({ timeout: 12000 });
    const offset = () => paragraph.evaluate((node) =>
      node.getBoundingClientRect().top - node.closest('[aria-label="会话消息"]')!.getBoundingClientRect().top,
    );
    await expect.poll(() => viewport.evaluate((node) =>
      node.scrollHeight - node.scrollTop - node.clientHeight,
    )).toBeLessThan(2);
    await paragraph.evaluate((node) => node.scrollIntoView({ block: "start", behavior: "instant" }));
    await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
    await expect(page.getByTestId("scroll-to-bottom")).toBeVisible();
    const originalTop = await viewport.evaluate((node) => node.scrollTop);
    const paragraphHeight = () => paragraph.evaluate((node) => node.getBoundingClientRect().height);
    const originalHeight = await paragraphHeight();
    const sidebar = page.locator("aside").first();
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await page.setViewportSize({ width: 720, height: 780 });
    await sidebar.getByTitle("绑定运行时：Native Fixture").click();
    await expect.poll(paragraphHeight).toBeGreaterThan(originalHeight);
    await expect(paragraph).toBeInViewport();
    await expect.poll(async () => Math.abs(await offset())).toBeLessThan(2);
    expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(originalTop + 100);
    await page.getByTestId("scroll-to-bottom").click();
    await expect(viewport.getByText(/^Paragraph 42 /)).toBeInViewport();
  });

  test("shows recent messages while recovering a cold bookmark, then returns to the original line", async () => {
    test.setTimeout(120_000);
    const { page } = stack;
    let delayHistory = false;
    await page.routeWebSocket("**/api/chord*", (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (delayHistory) setTimeout(() => ws.send(message), 500);
        else ws.send(message);
      });
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    const sidebar = page.locator("aside").first();
    const input = page.locator("textarea").first();
    const viewport = page.getByLabel("会话消息", { exact: true });
    // Exceed the initial 60-entry server window with real mock turns.
    for (let turn = 1; turn <= 45; turn++) {
      const prompt = "trigger_inspect_session turn" + String(turn).padStart(2, "0");
      await input.fill(prompt);
      await input.press("Enter");
      await page.waitForFunction((line) => {
        const view = document.querySelector('[aria-label="会话消息"]');
        const rows = view?.querySelectorAll("[data-from]");
        const last = rows?.[rows.length - 1];
        return view?.textContent?.includes(line) && last?.getAttribute("data-from") === "assistant" &&
          last.textContent?.includes("studio-ui");
      }, prompt);
    }
    const earlier = page.getByTitle("加载更早的历史消息");
    await earlier.click();
    await expect(viewport).toContainText("turn16");
    await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
      el.scrollTop = 50;
    });
    await expect(viewport).toContainText("turn01");
    await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true }));
      el.scrollTop = 80;
    });
    await expect(page.getByTestId("scroll-to-bottom")).toBeVisible();
    const top = await viewport.evaluate((el) => el.scrollTop);
    await page.clock.install();
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await page.clock.fastForward(610_000);
    await stack.restartDaemon();
    await expect(sidebar.getByTitle("绑定运行时：Alpha Runtime")).toBeVisible();
    delayHistory = true;
    await sidebar.getByTitle("绑定运行时：Alpha Runtime").click();
    await expect(page.getByText("正在恢复阅读位置…")).toBeVisible({ timeout: 15000 });
    await expect(viewport).toContainText("turn45");
    await expect(viewport).toContainText("turn01");
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(top, 0);
    await expect(viewport).not.toContainText("turn45");
    await page.getByTestId("scroll-to-bottom").click();
    await expect(viewport).toContainText("turn45");
    await expect(page.getByTestId("scroll-to-bottom")).toBeHidden();
    delayHistory = false;
    await earlier.click();
    await expect(viewport).toContainText("turn16");
    await earlier.click();
    await expect(viewport).toContainText("turn01");
    await viewport.evaluate((el) => { el.scrollTop = 80; });
    await input.fill("trigger_inspect_session turn46");
    await input.press("Enter");
    await expect(viewport.getByText("trigger_inspect_session turn46", { exact: true }).first()).toBeInViewport();
  });

  test("loads directories on expansion while Git is pending and refreshes changed ignore rules", async () => {
    const { page, workspaceA } = stack;
    mkdirSync(join(workspaceA, "source"));
    writeFileSync(join(workspaceA, "source", "demo.log"), "sample");
    writeFileSync(join(workspaceA, ".gitignore"), "*.tmp\n");
    let requests = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/fs/list") && url.searchParams.get("dir") === "source") requests++;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const gitRequested = page.waitForRequest("**/git/status?*mode=tree");
    await page.route("**/git/status?*mode=tree", async (route) => {
      await held;
      await route.fulfill({ json: { ok: true, repo: workspaceA, files: [] } });
    });
    await page.evaluate(() => localStorage.setItem("acp_workbench_prefs_v1", JSON.stringify({ sidebarOpen: true, fileTreeOpen: true })));
    await page.reload({ waitUntil: "domcontentloaded" });
    const tree = page.getByRole("tree", { name: "工作区文件" });
    const dir = tree.getByText("source", { exact: true });
    try {
      await gitRequested;
      await dir.hover();
      await page.waitForTimeout(400); // Previous hover prefetch fired after 250 ms.
      expect(requests).toBe(0);
      await dir.click();
      await expect(tree.getByText("demo.log")).toBeVisible();
      expect(requests).toBe(1);
    } finally {
      release();
    }
    const refreshed = page.waitForResponse((response) => response.url().includes("/fs/list?") &&
      new URL(response.url()).searchParams.get("dir") === "source");
    writeFileSync(join(workspaceA, ".gitignore"), "*.log\n");
    await refreshed;
    await expect(tree.getByRole("treeitem", { name: "demo.log" }).locator('[title*="已被 .gitignore 忽略"]')).toBeVisible();
  });

  test("keeps the sent file snapshot separate from live editor links and external citations", async () => {
    const { page, workspaceA } = stack;
    const input = page.getByTestId("composer-input");
    await input.fill("trigger_file_links @README");
    await page.getByTestId("composer-card").getByTitle("README.md", { exact: true }).click();
    await expect(page.locator("[data-mention-chip]")).toBeVisible();
    await input.press("Enter");
    const user = page.locator('[data-from="user"]');
    const reply = page.locator('[data-from="assistant"]');
    await expect(reply.getByText("打开说明")).toBeVisible({ timeout: 12000 });
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    writeFileSync(join(workspaceA, "README.md"), "# New version\nChanged on disk\n");
    await page.reload();
    await expect(user.locator('[data-file-reference="README.md"]')).toHaveText("@README.md", { timeout: 12000 });
    await user.getByRole("button", { name: "README.md", exact: true }).click();
    const snapshot = page.getByRole("dialog");
    await expect(snapshot.locator("pre")).toHaveText("# Workspace A");
    await page.keyboard.press("Escape");
    await expect(snapshot).toBeHidden();
    await expect(reply.locator("[data-file-reference]")).toHaveCount(2);
    await expect(reply.locator('[data-slot="citation-badge"]')).toHaveAttribute("href", "https://example.com/docs");
    await expect(reply.locator('a[href^="file:"], a[href*="outside.md"]')).toHaveCount(0);
    await reply.locator('[data-file-reference="README.md:2"]').click();
    await expect(page.locator(".cm-ai-flash")).toHaveText("Changed on disk");
    await reply.locator('[data-file-reference="README.md:1"]').click();
    await expect(page.locator(".cm-ai-flash")).toHaveText("# New version");
  });

  test("opens Codex checklist receipts as interactive checklists across reload", async () => {
    const { page } = stack;
    const input = page.locator("textarea").first();
    await input.fill("trigger_codex_checklist");
    await input.press("Enter");
    const item = page.getByRole("checkbox", { name: /撤销本轮时保留手动修改/ });
    await expect(item).toBeVisible({ timeout: 12000 });
    await item.click();
    await expect(item).toBeChecked();
    await expect(page.getByText("1 / 2 (50%)")).toBeVisible();
    await page.reload();
    await expect(item).toBeVisible({ timeout: 12000 });
    await expect(item).toBeChecked();
    await expect(page.getByText(/缺少可选项/)).toHaveCount(0);
  });

  test("restores a paused queue after reload and withdraws into an existing draft", async () => {
    const { page } = stack;
    const composer = page.locator("textarea").first();
    await composer.fill("trigger_cancel");
    await composer.press("Enter");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeVisible();
    await composer.fill("queued-test");
    await composer.press("Enter");
    const queue = page.getByTestId("composer-queue");
    await expect(queue).toContainText("queued-test");
    await page.getByRole("button", { name: "暂停", exact: true }).click();
    await expect(page.getByText(/已暂停 · 1/)).toBeVisible();
    await queue.getByRole("button", { name: "编辑排队消息" }).click();
    await queue.getByLabel("编辑消息内容").fill("saved-queue");
    await queue.getByRole("button", { name: "保存", exact: true }).click();
    await expect(queue.getByLabel("编辑消息内容")).toBeHidden();
    await expect(queue.getByText("saved-queue")).toBeVisible();
    await composer.fill("move-me");
    await composer.press("Enter");
    const rows = queue.getByRole("listitem");
    await expect(rows).toHaveCount(2);
    await rows.last().getByRole("button", { name: "调整顺序 2" }).press("ArrowUp");
    await expect(rows.first()).toContainText("move-me");
    await page.reload();
    await expect(page.getByText(/已暂停 · 2/)).toBeVisible({ timeout: 12000 });
    await expect(rows).toHaveText([/move-me/, /saved-queue/]);
    await rows.last().getByRole("button", { name: /移至队首/ }).click();
    await expect(rows.first()).toContainText("saved-queue");
    await composer.fill("existing draft");
    await rows.first().getByRole("button", { name: /撤回排队消息/ }).click();
    await expect(rows).toHaveCount(1);
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "清空", exact: true }).click();
    await expect(rows).toHaveCount(0);
    await expect(composer).toHaveValue("existing draft\nsaved-queue");
    await page.getByRole("button", { name: "继续队列" }).click();
    await expect(page.getByRole("button", { name: "继续队列" })).toBeHidden();
  });

  test("keeps split terminals visible when resized, floated and docked", async () => {
    const { page } = stack;
    await page.locator('[title^="集成终端"]').first().click();
    const terminal = page.getByLabel("终端工作区");
    await expect(terminal.locator(".xterm:visible")).toHaveCount(1);
    const sidebar = page.locator("aside").first();
    const bounds = await terminal.boundingBox();
    const side = await sidebar.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(side!.x + side!.width - 1);
    expect(bounds!.height).toBeLessThan(page.viewportSize()!.height * 0.3);
    const handle = page.getByRole("separator", { name: "调整终端高度" });
    const grip = (await handle.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + grip.width / 2, grip.y - 72, { steps: 8 });
    await page.mouse.up();
    await expect.poll(async () => (await terminal.boundingBox())!.height).toBeGreaterThan(bounds!.height + 50);
    await page.keyboard.press("Control+Backquote");
    await expect(terminal).toBeHidden();
    await page.keyboard.press("Control+Backquote");
    await expect.poll(async () => (await terminal.boundingBox())?.height ?? 0).toBeGreaterThan(bounds!.height + 50);
    await terminal.getByLabel("左右分屏").click();
    await expect(terminal.locator(".xterm:visible")).toHaveCount(2);
    await page.setViewportSize({ width: 900, height: 720 });
    await expect(terminal.locator(".xterm:visible")).toHaveCount(2);
    for (const theme of ["dark", "oled", "dim", "light"]) {
      await page.locator("html").evaluate((node, t) => node.setAttribute("data-theme", t), theme);
      await expect(terminal.locator(".xterm:visible")).toHaveCount(2);
      expect(await terminal.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    await terminal.getByRole("button", { name: "浮窗" }).click();
    await expect(terminal.locator(".xterm:visible")).toHaveCount(2);
    await terminal.getByRole("button", { name: "停靠" }).last().click();
    await terminal.getByLabel("隐藏全部终端").click();
  });

  test("opens an existing branch in an isolated worktree terminal and reviews only its changes", async () => {
    const { page, workspaceA } = stack;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceA, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "base");
    git("branch", "feature/preview");
    writeFileSync(join(workspaceA, "local-only.txt"), "keep");
    await page.locator('[title^="查看本地代码变更"]').first().click();
    await page.getByRole("button", { name: "分支与工作树" }).click();
    const create = page.getByRole("button", { name: "为分支创建工作树 feature/preview" });
    page.once("dialog", (dialog) => dialog.accept());
    await create.click();
    const launch = page.getByRole("button", { name: "打开终端 feature/preview" });
    await expect(launch).toBeEnabled();
    await expect(create).toHaveCount(0);
    const trees = git("worktree", "list", "--porcelain", "-z").split("\0\0");
    const target = trees.find((entry) => entry.includes("branch refs/heads/feature/preview"))!.split("\0")[0].slice(9);
    for (const theme of ["dark", "oled", "dim", "light"]) {
      await page.locator("html").evaluate((node, t) => node.setAttribute("data-theme", t), theme);
      await expect(launch).toBeVisible();
    }
    await launch.click();
    const terminal = page.getByLabel("终端工作区");
    const review = terminal.getByRole("button", { name: "查看终端目录的 Git 变更" });
    await expect(review).toContainText("feature/preview");
    await terminal.getByLabel("重命名终端").click();
    await terminal.getByLabel("终端名称").fill("Preview");
    await terminal.getByLabel("终端名称").press("Enter");
    await expect(terminal.getByRole("button", { name: "Preview", exact: true })).toBeVisible();
    await expect(terminal.getByText("单次", { exact: true })).toBeVisible();
    await terminal.locator(".xterm:visible").click();
    await page.keyboard.type("git branch --show-current > branch.txt");
    await page.keyboard.press("Enter");
    await expect.poll(() => existsSync(join(target, "branch.txt")) && readFileSync(join(target, "branch.txt"), "utf8").trim()).toBe("feature/preview");
    expect(git("status", "--porcelain")).toBe("?? local-only.txt");
    const result = terminal.getByRole("button", { name: "查看最近执行结果" });
    await expect(result).toContainText("退出 0");
    await terminal.locator(".xterm:visible").click();
    await page.keyboard.type("echo CHECK_ERROR >&2; exit 7");
    await page.keyboard.press("Enter");
    await expect(result).toContainText("退出 7");
    await result.click();
    const preview = page.getByRole("dialog");
    await expect(preview.locator("pre")).toContainText("CHECK_ERROR");
    await preview.getByRole("button", { name: "结果加入对话" }).click();
    await expect(page.getByTestId("composer-input")).toHaveValue("");
    await page.getByRole("button", { name: /移除 Preview · 退出 7/ }).click();
    await review.click();
    await expect(page.getByText("终端工作树", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "暂存 branch.txt", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "请 AI 起草" })).toBeDisabled();
    await page.getByRole("button", { name: "返回会话项目" }).click();
    await expect(page.getByRole("button", { name: "暂存 local-only.txt", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await terminal.getByRole("button", { name: "返回当前项目" }).click();
    await expect(review).toContainText("main");
    await expect(terminal.getByRole("button", { name: "Preview", exact: true })).toHaveCount(0);
  });

  test("explains a blocked pull and links to the untracked file", async () => {
    const { page, workspaceA, tmpDir } = stack;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceA });
    git("init", "-q", "-b", "main");
    git("add", "README.md");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgSign=false", "commit", "-qm", "initial");
    git("remote", "add", "origin", join(tmpDir, "offline.git"));
    writeFileSync(join(workspaceA, "local.json"), "{}");

    await page.locator('[title^="查看本地代码变更"]').first().click();
    await page.getByRole("button", { name: "远程与 PR" }).click();
    const panel = page.getByLabel("远程同步");
    const pull = panel.getByRole("button", { name: "拉取", exact: true });
    await expect(pull).toHaveAccessibleDescription(/1 个未跟踪文件/, { timeout: 15000 });
    await expect(pull).toBeDisabled();
    await page.setViewportSize({ width: 720, height: 780 });
    await panel.getByRole("button", { name: "查看变更" }).press("Enter");
    await expect(page.getByRole("button", { name: "暂存 local.json", exact: true })).toBeVisible();
  });

  test("commits only staged content, pushes locally and confirms before sharing a GitHub PR", async () => {
    const { page, workspaceA, tmpDir } = stack;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspaceA, encoding: "utf8" }).trim();
    const bare = join(tmpDir, "review.git");
    git("init", "-q", "--bare", "-b", "main", bare);
    git("init", "-q", "-b", "draft");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgSign", "false");
    git("remote", "add", "origin", bare);

    await page.locator('[title^="查看本地代码变更"]').first().click();
    const stage = page.getByRole("button", { name: "暂存 README.md", exact: true });
    await stage.click();
    await expect(page.getByText("已暂存 · 1")).toBeVisible();
    await page.getByRole("button", { name: "取消暂存", exact: true }).click();
    await expect(page.getByText("工作区 · 1")).toBeVisible();
    expect(git("ls-files")).toBe("");
    await stage.click();
    await expect(page.getByText("已暂存 · 1")).toBeVisible();
    const staged = git("show", ":README.md");
    writeFileSync(join(workspaceA, "README.md"), staged + "\nlocal edit\n");
    const message = page.getByLabel("提交说明", { exact: true });
    await message.fill("演示提交");
    const commit = page.getByRole("button", { name: "提交暂存区", exact: true });
    page.once("dialog", (dialog) => {
      // Move the unborn branch without touching the staged tree.
      git("symbolic-ref", "HEAD", "refs/heads/demo");
      void dialog.accept();
    });
    await commit.click();
    await expect(page.getByText(/分支、HEAD 或暂存区已变化/)).toBeVisible();
    await expect(message).toHaveValue("演示提交");
    expect(git("branch", "--list")).toBe("");
    page.once("dialog", (dialog) => dialog.accept());
    await commit.click();
    await expect(message).toHaveValue("");
    expect(git("show", "HEAD:README.md")).toBe(staged);
    expect(git("diff", "--", "README.md")).toContain("+local edit");

    const restore = page.getByRole("button", { name: "放弃未暂存修改 README.md" });
    await expect(restore).toBeEnabled();
    page.once("dialog", (dialog) => {
      writeFileSync(join(workspaceA, "README.md"), staged + "\nnewer edit\n++ retained line\n");
      void dialog.accept();
    });
    await restore.click();
    await expect(page.getByText(/请重新审查后再放弃修改/)).toBeVisible();
    expect(git("diff", "--", "README.md")).toContain("+newer edit");
    await expect(page.getByText("++ retained line", { exact: true })).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await restore.click();
    await expect(restore).toHaveCount(0);
    expect(git("diff")).toBe("");

    const refresh = page.getByRole("heading", { name: "代码变更" }).locator("..").getByTitle("刷新");
    writeFileSync(join(workspaceA, "README.md"), "line\n".repeat(2010));
    await refresh.click();
    await expect(page.getByText(/仅显示前 2000 行/)).toBeVisible();
    await expect(restore).toBeDisabled();
    await expect(page.getByRole("button", { name: "放弃此块" })).toHaveCount(0);
    git("restore", "--", "README.md");
    await refresh.click();
    await expect(restore).toHaveCount(0);

    await page.getByRole("button", { name: "远程与 PR" }).click();
    const panel = page.getByLabel("远程同步");
    await expect(panel).toContainText("origin/demo");
    const push = panel.getByRole("button", { name: "推送", exact: true });
    page.once("dialog", (d) => d.dismiss());
    await push.click();
    expect(git("--git-dir=" + bare, "branch", "--list")).toBe("");
    page.once("dialog", (d) => d.accept());
    await push.click();
    await expect(panel).toContainText("已推送");
    await expect(panel).toContainText("领先 0 · 落后 0");
    expect(git("--git-dir=" + bare, "rev-parse", "demo")).toBe(git("rev-parse", "HEAD"));
    await panel.getByRole("button", { name: "添加远程" }).click();
    await panel.getByLabel("远程名称").fill("review");
    await panel.getByLabel("仓库地址").fill("https://github.com/example/review.git");
    await panel.getByRole("button", { name: "添加", exact: true }).click();
    await expect(panel.getByLabel("PR 标题")).toHaveValue("演示提交");
    await panel.getByLabel("目标分支").fill("main");
    await panel.getByLabel("PR 说明").fill("测试说明");
    await expect(panel.getByRole("button", { name: "草稿", exact: true })).toHaveAttribute("aria-pressed", "true");
    await page.setViewportSize({ width: 720, height: 780 });
    for (const theme of ["dark", "oled", "dim", "light"]) {
      await page.locator("html").evaluate((node, t) => node.setAttribute("data-theme", t), theme);
      expect(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    let prompt = "";
    page.once("dialog", (d) => {
      prompt = d.message();
      void d.dismiss();
    });
    await panel.getByRole("button", { name: "创建 PR", exact: true }).click();
    expect(prompt).toContain("demo → main");
    await expect(panel.getByLabel("PR 说明")).toHaveValue("测试说明");
  });

  test("keeps a generated form editable after a dropped submission and accepts a retry", async () => {
    const { page } = stack;
    let dropNext = false;
    let dropped = false;
    await page.routeWebSocket("**/api/chord*", (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        if (dropNext && !dropped) {
          dropped = true;
          void socket.close({ code: 1012, reason: "Dropped test submission" });
          void server.close();
          return;
        }
        server.send(message);
      });
      server.onMessage((message) => socket.send(message));
    });
    await page.reload();
    const composer = page.locator("textarea").first();
    await composer.fill("trigger_generative_ui");
    await composer.press("Enter");
    const submit = page.getByRole("button", { name: "验证连接并保存", exact: true });
    const host = page.locator("form").filter({ hasText: "数据库主机" }).getByRole("textbox").first();
    await expect(submit).toBeVisible();
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await host.fill("retry-host");
    dropNext = true;
    await submit.click();
    await expect.poll(() => dropped).toBe(true);
    await expect(page.getByText("未能确认提交，请检查连接后重试。", { exact: true })).toBeVisible();
    await expect(page.getByText("已提交", { exact: true })).toHaveCount(0);
    await expect(host).toHaveValue("retry-host");
    const retry = page.getByRole("button", { name: "重试提交", exact: true });
    await expect(retry).toBeEnabled();
    await expect(page.getByRole("button", { name: /Chord 实时同步中/ })).toBeVisible();
    await retry.click();
    await expect(page.getByText("已提交", { exact: true })).toBeVisible();
    await expect(page.locator('[data-from="user"]').filter({ hasText: "retry-host" })).toHaveCount(1);
  });

  test("confirms session removal, separates local from external deletion, and preserves history on failure", async () => {
    const { page, workspaceA } = stack;
    const log = join(workspaceA, ".mock-deleted-sessions");
    const confirm = page.getByRole("dialog", { name: "确认删除会话" });
    const sidebar = page.locator("aside").first();
    const composer = page.locator("textarea").first();
    const send = async (label: string) => {
      await composer.fill(label);
      await composer.press("Enter");
      await expect(sidebar.getByRole("treeitem", { name: new RegExp(label) })).toBeVisible();
      await expect(page.locator('[data-from="assistant"]').last()).toContainText("All stream segments delivered successfully.");
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    };

    await send("local-removal");
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await send("external-removal");
    const localRow = sidebar.getByRole("treeitem", { name: /local-removal/ });
    await localRow.getByRole("button", { name: /Actions for/ }).click({ force: true });
    await page.getByText("删除此会话", { exact: true }).click();
    await expect(confirm).toBeVisible();
    await confirm.getByRole("button", { name: "取消", exact: true }).click();
    await expect(localRow).toBeVisible();
    await localRow.getByRole("button", { name: /Actions for/ }).click({ force: true });
    await page.getByText("删除此会话", { exact: true }).click();
    await confirm.getByRole("button", { name: "仅从秋水移除", exact: true }).click();
    await expect(localRow).toHaveCount(0);
    expect(existsSync(log)).toBe(false);

    const remoteRow = sidebar.getByRole("treeitem", { name: /external-removal/, includeHidden: true });
    await page.getByRole("button", { name: "更多会话与智能体操作" }).click();
    await page.getByRole("button", { name: "删除会话", exact: true }).click();
    await expect(confirm).toBeVisible();
    writeFileSync(join(workspaceA, ".mock-reject-delete"), "");
    const external = confirm.getByRole("button", { name: "同时删除外部记录", exact: true });
    await external.click();
    await expect(confirm.getByRole("alert")).toHaveText("无法确认删除外部记录，秋水中的会话未移除。");
    await expect(remoteRow).toHaveCount(1);
    expect(existsSync(log)).toBe(false);
    unlinkSync(join(workspaceA, ".mock-reject-delete"));
    await external.click();
    await expect(remoteRow).toHaveCount(0);
    expect(readFileSync(log, "utf8").trim()).toBe("mock-session-2");
    await expect(confirm).toBeHidden();
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await send("replacement-session");
  });

  test("renders interactive React and HTML previews without public network access", async () => {
    const { context, page } = stack;
    const appOrigin = new URL(stack.appUrl()).origin;
    const externalRequests: string[] = [];
    await context.route(/^https?:\/\//, async (route) => {
      const url = route.request().url();
      if (new URL(url).origin === appOrigin) return route.continue();
      externalRequests.push(url);
      await route.abort("internetdisconnected");
    });

    const composer = page.locator("textarea").first();
    await composer.fill("trigger_offline_previews");
    await composer.press("Enter");
    const reactFrame = page.locator('iframe[title="离线 React 预览"]');
    const htmlFrame = page.locator('iframe[title="交互原型预览"]');
    await expect(reactFrame).toHaveAttribute("sandbox", "allow-scripts");
    await expect(htmlFrame).toHaveAttribute("sandbox", "allow-scripts");
    const react = reactFrame.contentFrame().getByRole("button", { name: /^React count:/ });
    const html = htmlFrame.contentFrame().getByRole("button", { name: /^HTML/ });
    await expect(react).toHaveCSS("padding-top", "16px");
    await expect(react).toHaveText("React count: 0");
    await react.click();
    await expect(react).toHaveText("React count: 1");
    await expect(html).toHaveCSS("padding-top", "16px");
    await html.click();
    await expect(html).toHaveText("HTML clicked");
    expect(externalRequests).toEqual([]);
  });

  test("switches runtimes across welcome picker, header chip, sidebar project menu, and session settings", async () => {
    const { page } = stack;

    // 1. Welcome screen shows runtime picker with built-in + custom runtimes.
    const welcomePicker = page.getByTestId("welcome-runtime-picker");
    await expect(welcomePicker).toBeVisible({ timeout: 15_000 });
    await expect(welcomePicker.locator('[data-runtime-id="codex"]')).toBeVisible();
    await expect(welcomePicker.locator('[data-runtime-id="claude"]')).toBeVisible();
    await expect(welcomePicker.locator('[data-runtime-id="mock-alpha"]')).toBeVisible();
    await expect(welcomePicker.locator('[data-runtime-id="mock-beta"]')).toBeVisible();

    // 2. Clicking Beta Runtime on the welcome picker switches runtime AND auto-connects in background.
    await welcomePicker.locator('[data-runtime-id="mock-beta"]').click();
    await expect(page.getByRole("heading", { name: "Beta Runtime" })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("agent-chip")).toContainText("Beta Runtime");
    await expect(page.locator("textarea").first()).toHaveAttribute("placeholder", /Beta Runtime/);
    await expect(page.getByText("已连接", { exact: true }).first()).toBeVisible({ timeout: 15_000 });

    // 3. Switching via top-left header chip closes the popover immediately and switches to Alpha Runtime.
    await page.getByTestId("agent-chip").click();
    const agentDialog = page.getByRole("dialog", { name: "智能体状态" });
    await expect(agentDialog).toBeVisible();
    await agentDialog.getByRole("button", { name: /Alpha Runtime/ }).click();
    await expect(agentDialog).toHaveCount(0);
    await expect(page.getByTestId("agent-chip")).toContainText("Alpha Runtime");
    await expect(page.getByRole("heading", { name: "Alpha Runtime" })).toBeVisible({ timeout: 10_000 });

    // 4. Project row `...` menu in sidebar shows real actions (NOT broken rename/delete) and switches runtime on new session.
    const sidebar = page.locator("aside").first();
    const projectActionBtn = sidebar.getByRole("button", { name: "Actions for workspace-a" });
    await projectActionBtn.click({ force: true });
    const projectMenu = page.getByRole("menu");
    await expect(projectMenu).toBeVisible();
    await expect(projectMenu.getByText("选择运行时新建会话")).toBeVisible();
    await expect(projectMenu.getByRole("button", { name: "重命名" })).toHaveCount(0);
    await projectMenu.getByRole("button", { name: /Beta Runtime/ }).click();
    await expect(page.getByTestId("agent-chip")).toContainText("Beta Runtime");

    // 5. Session Settings modal also exposes runtime switcher.
    await sidebar.getByRole("button", { name: "会话设置" }).click();
    const runtimeSelect = page.getByLabel("智能体运行时");
    await expect(runtimeSelect).toBeVisible();
    await runtimeSelect.selectOption("mock-alpha");
    await expect(page.getByTestId("agent-chip")).toContainText("Alpha Runtime");
    execFileSync("git", ["init", "-q", "-b", "settings-target"], { cwd: stack.workspaceB });
    await page.getByPlaceholder(stack.workspaceA, { exact: true }).fill(stack.workspaceB);
    await page.getByRole("button", { name: "创建会话", exact: true }).click();
    await expect(runtimeSelect).toBeHidden();
    await expect(page.locator('span[title^="会话 "]').first()).toBeVisible();
    await expect(page.getByText(stack.workspaceB, { exact: true })).toBeVisible();
    await expect(page.getByLabel("终端工作区")).toHaveCount(0);
    await page.locator('[title^="集成终端"]').first().click();
    await expect(page.getByRole("button", { name: "查看终端目录的 Git 变更" })).toContainText("settings-target");
  });

  test("streams chat across multiple runtimes, shows sidebar runtime badges, isolates workspaces, and persists across reload", async () => {
    const { page, workspaceA, workspaceB } = stack;
    const sidebar = page.locator("aside").first();
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15_000 });

    // 1. Send turn under Alpha Runtime in workspace-a.
    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(workspaceA, {
      timeout: 15_000,
    });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText("studio-ui");
    // Sidebar session row displays Alpha Runtime badge!
    await expect(sidebar.getByTitle("绑定运行时：Alpha Runtime")).toBeVisible({ timeout: 10_000 });

    // 2. Native session modes render verbatim inside `…` popover and persist via ACP session/set_mode.
    await page.getByTestId("composer-more").click();
    const moreDialog = page.getByRole("dialog", { name: "更多输入选项" });
    await expect(moreDialog).toBeVisible();
    const modeSelect = moreDialog.locator("select").first();
    await expect(modeSelect).toHaveValue("auto");
    const optionTexts = await modeSelect.locator("option").allTextContents();
    expect(optionTexts).toEqual(["Read Only", "Auto", "Full Access"]);
    await modeSelect.selectOption("full-access");
    await page.keyboard.press("Escape");

    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText('"mode":"full-access"', {
      timeout: 15_000,
    });

    const toggleTerminal = page.locator('[title^="集成终端"]').first();
    const terminal = page.getByLabel("终端工作区").filter({ visible: true });
    await toggleTerminal.click();
    await terminal.getByLabel("重命名终端").click();
    await terminal.getByLabel("终端名称").fill("Alpha shell");
    await terminal.getByLabel("终端名称").press("Enter");
    await terminal.getByLabel("左右分屏").click();
    await expect(terminal.locator(".xterm:visible")).toHaveCount(2);

    // 3. Create a second session in the SAME workspace using Beta Runtime.
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible({ timeout: 10_000 });
    await expect(toggleTerminal).toHaveAttribute("aria-pressed", "false");
    await expect(terminal).toHaveCount(0);
    await page.getByTestId("welcome-runtime-picker").locator('[data-runtime-id="mock-beta"]').click();
    await expect(page.getByTestId("agent-chip")).toContainText("Beta Runtime");

    await toggleTerminal.click();
    await expect(terminal.locator(".xterm:visible")).toHaveCount(1);
    await expect(terminal.getByRole("button", { name: "Alpha shell", exact: true })).toHaveCount(0);
    await terminal.getByLabel("重命名终端").click();
    await terminal.getByLabel("终端名称").fill("Beta shell");
    await terminal.getByLabel("终端名称").press("Enter");
    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(workspaceA, {
      timeout: 15_000,
    });
    await expect(sidebar.getByTitle("绑定运行时：Beta Runtime")).toBeVisible({ timeout: 10_000 });
    await expect(sidebar.getByTitle("绑定运行时：Alpha Runtime")).toBeVisible();

    await expect(terminal.getByRole("button", { name: "Beta shell", exact: true })).toBeVisible();
    await terminal.getByLabel("隐藏全部终端").click();
    await sidebar.getByTitle("绑定运行时：Alpha Runtime").click();
    await expect(terminal.getByRole("button", { name: "Alpha shell", exact: true })).toBeVisible();
    await expect(terminal.locator(".xterm:visible")).toHaveCount(2);
    await sidebar.getByTitle("绑定运行时：Beta Runtime").click();
    await expect(terminal).toHaveCount(0);
    await toggleTerminal.click();
    await expect(terminal.getByRole("button", { name: "Beta shell", exact: true })).toBeVisible();

    // 4. Hard browser reload restores Durable SQLite state via Chord WS intact.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(workspaceA, {
      timeout: 15_000,
    });
    await expect(sidebar.getByTitle("绑定运行时：Alpha Runtime")).toBeVisible({ timeout: 10_000 });
    await expect(sidebar.getByTitle("绑定运行时：Beta Runtime")).toBeVisible();

    // 5. Switch workspace to workspace-b via URL/workspace flow and confirm real cwd updates.
    await page.goto(stack.appUrl(workspaceB), { waitUntil: "domcontentloaded" });
    await expect(input).toBeVisible({ timeout: 15_000 });
    await sidebar.getByRole("button", { name: "新会话", exact: true }).first().click();
    // The welcome view displays portable separators even on Windows.
    await expect(page.getByText(workspaceB.replaceAll("\\", "/"))).toBeVisible({ timeout: 10_000 });
    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(workspaceB, {
      timeout: 15_000,
    });
  });

  test("completes ACP permission approval, survives gateway restart, and resumes interrupted turns with one click", async () => {
    const { page } = stack;
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15_000 });

    // 1. Trigger a real ACP permission request and approve it from the browser modal.
    const sidebar = page.locator("aside").first();
    await input.fill("trigger_permission");
    await input.press("Enter");
    const permDialog = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(permDialog).toBeVisible({ timeout: 15_000 });
    // Sidebar must reflect `awaiting` while permission is pending.
    await expect(sidebar.locator('[data-session-liveness="awaiting"]').first()).toBeVisible({
      timeout: 10_000,
    });
    await permDialog.getByRole("button", { name: /Allow|批准执行|允许一次/ }).first().click();
    await expect(page.locator('[data-from="assistant"]').last()).toContainText("allow", {
      timeout: 15_000,
    });
    // After settling, the live runtime handle stays hot-attached in Daemon (`attached`).
    await expect(sidebar.locator('[data-session-liveness="attached"]').first()).toBeVisible({
      timeout: 10_000,
    });

    // 2. Restart ONLY the HTTP Gateway — detached Chord Daemon keeps conversation alive!
    await stack.restartGateway();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText("allow", {
      timeout: 15_000,
    });

    // 3. Hard-crash the Daemon mid-turn via SIGKILL -> restart -> verify automatic zero-click continuation!
    await input.fill("trigger_cancel");
    await input.press("Enter");
    await expect(page.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 15_000 });

    await stack.crashAndRestartDaemon();

    // Without reloading or clicking any button, Chord reconnects, shows the sealed `已中断` turn,
    // automatically resumes & finishes the task, and hides any stale manual-resume banner!
    await expect(page.getByText("已中断", { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      "Auto-resumed after crash and completed remaining work. (contextIncluded=true)",
      { timeout: 15_000 },
    );
    // Automatic recovery remains in the durable log, never as a user-authored bubble.
    await expect(page.locator('[data-from="user"]').last()).toContainText("trigger_cancel");
    await expect(page.locator('[data-from="user"]')).toHaveCount(2);
    await expect(page.locator('[data-turn-status="interrupted"]')).toHaveCount(0);

    // 4. When auto-resume is explicitly disabled (AUTUMNFLOW_AUTO_RESUME_INTERRUPTED=0),
    // interrupting a turn still surfaces the `已中断` badge + one-click「继续执行」manual recovery.
    await input.fill("trigger_cancel");
    await input.press("Enter");
    await expect(page.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 15_000 });

    await stack.restartDaemon({
      drain: false,
      extraEnv: { AUTUMNFLOW_AUTO_RESUME_INTERRUPTED: "0" },
    });
    await page.reload({ waitUntil: "domcontentloaded" });

    const interruptedBanner = page.locator('[data-turn-status="interrupted"]').last();
    await expect(interruptedBanner).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("已中断", { exact: true }).last()).toBeVisible();
    // Sidebar clearly surfaces the interrupted session status until resumed.
    await expect(sidebar.locator('[data-session-liveness="interrupted"]').first()).toBeVisible({
      timeout: 10_000,
    });

    const resumeBtn = interruptedBanner.getByRole("button", { name: "继续执行" });
    await expect(resumeBtn).toBeVisible();
    await resumeBtn.click();

    await expect(page.locator('[data-from="user"]').last()).toContainText("继续执行", {
      timeout: 10_000,
    });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      "All stream segments delivered successfully.",
      { timeout: 15_000 },
    );
    await expect(sidebar.locator('[data-session-liveness="attached"]').first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test("persists pending permission across daemon restart without auto-dismissing on Escape and resumes when approved", async () => {
    const { page } = stack;
    const input = page.locator("textarea").first();
    const sidebar = page.locator("aside").first();
    await expect(input).toBeVisible({ timeout: 15_000 });

    await input.fill("trigger_permission");
    await input.press("Enter");
    const permDialog = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(permDialog).toBeVisible({ timeout: 15_000 });
    await expect(permDialog.getByRole("button", { name: "Dismiss" })).toHaveCount(0);

    // Pressing Escape must never dismiss or cancel the permission.
    await page.keyboard.press("Escape");
    await expect(permDialog).toBeVisible();

    // Restart the daemon cleanly (simulating app update / restart) and reload browser.
    await stack.restartDaemon({ drain: false });
    await page.reload({ waitUntil: "domcontentloaded" });

    // Permission survives restart with persisted badge and sidebar awaiting status.
    const persistedDialog = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(persistedDialog).toBeVisible({ timeout: 15_000 });
    await expect(persistedDialog).toContainText("跨重启保留");
    await expect(sidebar.locator('[data-session-liveness="awaiting"]').first()).toBeVisible({
      timeout: 10_000,
    });

    // Approving after restart clears the dialog and runs the continuation turn.
    await persistedDialog.getByRole("button", { name: /Allow|批准执行|允许一次/ }).first().click();
    await expect(persistedDialog).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      "All stream segments delivered successfully.",
      { timeout: 15_000 },
    );
  });

  test("renders native thinking level selector, separates Reasoning from Tool calls, and renders Streamdown markdown", async () => {
    const { page } = stack;
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15_000 });

    // Establish ACP session via first prompt (auto-connects and hydrates session configOptions).
    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      '"thoughtLevel":"high"',
      { timeout: 15_000 },
    );

    // 1. Native `thought_level` select renders directly beside the model picker with verbatim agent labels.
    const effortPill = page.getByTestId("composer-effort");
    await expect(effortPill).toBeVisible({ timeout: 15_000 });
    const effortSelect = effortPill.locator("select");
    await expect(effortSelect).toHaveValue("high");
    expect(await effortSelect.locator("option").allTextContents()).toEqual([
      "Low",
      "Medium",
      "High",
      "Extra",
    ]);

    // Switching thinking level persists to the real ACP agent via session/set_config_option.
    await effortSelect.selectOption("xhigh");
    await input.fill("trigger_inspect_session");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      '"thoughtLevel":"xhigh"',
      { timeout: 15_000 },
    );

    // 2. Turn with thought + execute tool + markdown renders separated ReasoningPanel & ToolActivityPanel + Streamdown code block.
    await input.fill("trigger_think_and_tool");
    await input.press("Enter");
    const assistantCard = page.locator('[data-from="assistant"]').last();
    await expect(assistantCard).toContainText("检查已完成", { timeout: 15_000 });
    await expect(assistantCard.locator('[data-streamdown="code-block"]')).toBeVisible({
      timeout: 10_000,
    });

    const reasoningRoot = assistantCard.locator('[data-slot="reasoning-root"]');
    const toolGroupRoot = assistantCard.locator('[data-slot="tool-group-root"]');
    await expect(reasoningRoot).toBeVisible();
    await expect(toolGroupRoot).toBeVisible();
    // Reasoning and Tools must be separate sibling panels (never nested inside each other).
    await expect(reasoningRoot.locator('[data-slot="tool-group-root"]')).toHaveCount(0);
    await expect(toolGroupRoot.locator('[data-slot="reasoning-root"]')).toHaveCount(0);

    // Expand ReasoningPanel -> reveals thought trace.
    await reasoningRoot.locator('[data-slot="reasoning-trigger"]').click();
    await expect(reasoningRoot.locator("[data-reasoning-trace]")).toContainText(
      "Step 1: Inspecting environment before running shell check.",
    );

    // Expand ToolActivityPanel -> shows exit 0 badge and expands terminal output cleanly.
    await toolGroupRoot.locator('[data-slot="tool-group-trigger"]').click();
    const toolCard = toolGroupRoot.locator('[data-slot="af-tool-card"]').first();
    await expect(toolCard).toBeVisible();
    await expect(toolCard).toContainText("exit 0");

    // Geometric UI alignment regression checks:
    // 1. Assistant message card left & right edges align flush with the Composer card below it.
    const assistantBox = await assistantCard.locator(".acp-stream-ring").boundingBox();
    const composerBox = await page.getByTestId("composer-card").boundingBox();
    expect(assistantBox).toBeTruthy();
    expect(composerBox).toBeTruthy();
    expect(Math.abs(assistantBox!.x - composerBox!.x)).toBeLessThanOrEqual(2);
    expect(
      Math.abs((assistantBox!.x + assistantBox!.width) - (composerBox!.x + composerBox!.width)),
    ).toBeLessThanOrEqual(2);

    // 2. Tool row right-most chevron aligns vertically with the tool group header chevron.
    const groupChevronBox = await toolGroupRoot
      .locator('[data-slot="tool-group-trigger-chevron"]')
      .boundingBox();
    const rowChevronBox = await toolCard
      .getByRole("button", { name: "展开工具详情" })
      .boundingBox();
    expect(groupChevronBox).toBeTruthy();
    expect(rowChevronBox).toBeTruthy();
    expect(
      Math.abs(
        (groupChevronBox!.x + groupChevronBox!.width / 2) -
          (rowChevronBox!.x + rowChevronBox!.width / 2),
      ),
    ).toBeLessThanOrEqual(2);

    await toolCard.locator('[data-slot="collapsible-trigger"]').click();
    await expect(toolCard.locator('[data-slot="af-tool-terminal"]')).toContainText("echo hello-120fps");
    await expect(toolCard.locator('[data-slot="af-tool-terminal"]')).toContainText("hello-120fps");

    // 3. Verify `跳到最新` button switches theme cleanly across dark & light modes with WCAG AAA contrast
    // (no dark:bg-input/30 dark-on-dark collision from outline variant).
    const scrollBtn = page.getByTestId("scroll-to-bottom");
    await expect(scrollBtn).toBeAttached();
    const readButtonContrast = () =>
      scrollBtn.evaluate((el) => {
        const cs = getComputedStyle(el);
        const parse = (rgb: string) => {
          const m = rgb.match(/\d+(\.\d+)?/g);
          return m ? m.slice(0, 3).map(Number) : [0, 0, 0];
        };
        const lum = ([r, g, b]: number[]) => {
          const toLin = (c: number) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
          };
          return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
        };
        const l1 = lum(parse(cs.color));
        const l2 = lum(parse(cs.backgroundColor));
        const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        return { color: cs.color, bg: cs.backgroundColor, ratio };
      });

    const darkContrast = await readButtonContrast();
    expect(darkContrast.ratio).toBeGreaterThan(7);

    // Toggle to light theme via the real UI button and verify both fg & bg invert cleanly.
    const themeToggle = page.getByRole("button", { name: /切换深色 \/ 浅色/ });
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect.poll(async () => (await readButtonContrast()).color).not.toBe(darkContrast.color);
    const lightContrast = await readButtonContrast();
    expect(lightContrast.ratio).toBeGreaterThan(7);
    expect(lightContrast.bg).not.toBe(darkContrast.bg);

    // Restore dark theme cleanly.
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("enforces host approval policy, renders execution/proposed plans, and forwards multi-question answers end-to-end", async () => {
    const { page } = stack;
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15_000 });

    // Start a fresh session and switch Host Approval Strategy to `全自动` (`auto_all`) from the composer popover.
    await page.locator("aside").first().getByRole("button", { name: "新会话", exact: true }).first().click();
    await page.getByTestId("composer-more").click();
    const moreDialog = page.getByRole("dialog", { name: "更多输入选项" });
    await expect(moreDialog).toBeVisible();
    await moreDialog.locator('[data-approval-mode="auto_all"]').click();
    await page.keyboard.press("Escape");

    await expect(page.getByTestId("composer-approval-pill")).toContainText("全自动");

    // 1. Under `auto_all`, a normal execute permission auto-approves with ZERO modal interruption!
    await input.fill("trigger_host_approval_exec");
    await input.press("Enter");
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      'HostApprovalExec outcome={"outcome":{"outcome":"selected","optionId":"allow"}}',
      { timeout: 15_000 },
    );
    await expect(page.getByRole("dialog", { name: "等待你的选择" })).toHaveCount(0);

    // 2. Persists `auto_all` in Durable SQLite across browser reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("composer-approval-pill")).toContainText("全自动", {
      timeout: 15_000,
    });

    // 3. Trigger structured execution plan + plan_proposed + 2-question (radio + multi-select) card.
    // Even under `auto_all`, structured questions MUST force the interactive modal (safety redline).
    await input.fill("trigger_plan_and_question");
    await input.press("Enter");

    const questionDialog = page.getByRole("dialog", { name: "等待你的选择" });
    await expect(questionDialog).toBeVisible({ timeout: 15_000 });

    // Structured execution plan and proposed plan card both stream live while waiting for the user's answer!
    const execPlan = page.locator('[data-slot="execution-plan"]').last();
    await expect(execPlan).toBeVisible({ timeout: 10_000 });
    await expect(execPlan).toContainText("1 / 3");
    await expect(execPlan).toContainText("补齐宿主审批策略与多题选项卡");

    const proposedCard = page.getByTestId("plan-proposed-card");
    await expect(proposedCard).toBeVisible({ timeout: 10_000 });
    await expect(proposedCard).toContainText("重构实施计划");

    // Answer Question 1 (single-choice radio) -> auto-advances to Question 2.
    await expect(questionDialog).toContainText("核心分层倾向采用哪种架构");
    await questionDialog.getByRole("button", { name: /六边形架构/ }).click();

    // Answer Question 2 (multi-select checkboxes: pick 2 options) -> submit!
    await expect(questionDialog.getByRole("button", { name: /单元测试/ })).toBeVisible({
      timeout: 5_000,
    });
    await questionDialog.getByRole("button", { name: /单元测试/ }).click();
    await questionDialog.getByRole("button", { name: /E2E 实测/ }).click();
    await questionDialog.getByRole("button", { name: /提交回答/ }).click();

    await expect(questionDialog).toHaveCount(0, { timeout: 10_000 });
    const reply = page.locator('[data-from="assistant"]').last();
    await expect(reply).toContainText('"arch":["hex"]', { timeout: 15_000 });
    await expect(reply).toContainText('"checks":["unit","e2e"]');

    // 4. Approve the proposed plan card -> dismisses the card and sends execution confirmation!
    await proposedCard.getByRole("button", { name: "批准并执行" }).click();
    await expect(proposedCard).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('[data-from="user"]').last()).toContainText(
      "已批准以上执行方案，请按计划开始执行。",
      { timeout: 10_000 },
    );
    await expect(page.locator('[data-from="assistant"]').last()).toContainText(
      "All stream segments delivered successfully.",
      { timeout: 15_000 },
    );

    // 5. Image attachment sends cleanly via Chord PromptBlockSchema (regression for `args/blocks/0/name: missing`).
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.setInputFiles({
      name: "image.png",
      mimeType: "image/png",
      buffer: Buffer.from(tinyPngBase64, "base64"),
    });
    await expect(page.getByText("image.png")).toBeVisible({ timeout: 5_000 });
    // A dashboard request must not take the draft or send its attachment to the agent.
    await input.fill("私有草稿");
    await page.getByTitle(/AI 原生运维看板/).click();
    await page.getByRole("button", { name: "让 AI 诊断" }).click();
    const diagnosis = page.locator('[data-from="user"]').last();
    await expect(diagnosis).toContainText("SRE 诊断助手", { timeout: 10_000 });
    await expect(diagnosis).not.toContainText("私有草稿");
    await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden();
    await expect(page.locator('[data-from="assistant"]').last()).not.toContainText("Verified image");
    await expect(input).toHaveValue("私有草稿");
    await expect(page.getByText("image.png")).toBeVisible();
    await input.fill("附带一张截图请查收");
    await input.press("Enter");
    await expect(page.locator('[data-from="user"]').last()).toContainText("附带一张截图请查收", {
      timeout: 10_000,
    });
    await expect(page.getByText("args/blocks/0/name: missing")).toHaveCount(0);
    const imageReply = page.locator('[data-from="assistant"]').last();
    await expect(imageReply).toContainText("Verified image", { timeout: 15_000 });
    await expect(imageReply).toContainText(
      "All stream segments delivered successfully.",
      { timeout: 15_000 },
    );
    // Settled reply folds pre-tool narration into `阶段推进记录 (已收拢)` and freezes stale `in_progress` plan steps.
    await expect(imageReply).toContainText("阶段推进记录 (已收拢)");
    await expect(imageReply.locator('[data-slot="message-body"]')).not.toContainText("Hello from Mock ACP Agent!");
    await expect(imageReply.locator('[data-slot="execution-plan"] [data-slot="todo-status-spinner"]')).toHaveCount(0);
    await expect(imageReply.locator('[data-slot="execution-plan"]')).toContainText("已暂停");

    // 6. Existing conversation locks its runtime inside agent-chip popover; switching requires starting a new session.
    await page.getByTestId("agent-chip").click();
    const lockedDialog = page.getByRole("dialog", { name: "智能体状态" });
    await expect(lockedDialog).toBeVisible();
    await expect(lockedDialog.getByTestId("agent-locked-notice")).toBeVisible();
    await expect(lockedDialog.getByText("当前会话已锁定此智能体")).toBeVisible();
    await lockedDialog.getByRole("button", { name: /新建会话切换/ }).click();
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible({ timeout: 10_000 });
  });

  test("lands accurately on the clicked preview-rail turn on the first click after switching back to a long session", async () => {
    test.setTimeout(90_000);
    const { page } = stack;
    await page.setViewportSize({ width: 1100, height: 640 });
    const sidebar = page.locator("aside").first();
    const input = page.locator("textarea").first();
    const viewport = page.getByLabel("会话消息", { exact: true });
    await expect(input).toBeVisible({ timeout: 15_000 });

    // Create 8 real turns whose assistant replies span multiple screens when combined.
    const totalTurns = 8;
    for (let turn = 1; turn <= totalTurns; turn++) {
      const prompt = `rail-jump-turn-${turn}`;
      await input.fill(prompt);
      await input.press("Enter");
      await expect(page.locator('[data-from="user"]').nth(turn - 1)).toContainText(prompt, {
        timeout: 10_000,
      });
      await expect(page.locator('[data-from="assistant"]').nth(turn - 1)).toContainText(
        "All stream segments delivered successfully.",
        { timeout: 15_000 },
      );
      await expect(page.getByRole("button", { name: "停止", exact: true })).toBeHidden({
        timeout: 10_000,
      });
    }

    // Switch away to a fresh draft, then switch back to this long conversation (fresh mount snapped to bottom).
    await sidebar.getByRole("button", { name: "在 workspace-a 中新建会话" }).click({ force: true });
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible({ timeout: 10_000 });
    await sidebar.getByTitle("绑定运行时：Alpha Runtime").click();
    await expect(viewport.getByText(`rail-jump-turn-${totalTurns}`)).toBeAttached({ timeout: 10_000 });
    await expect
      .poll(() => viewport.evaluate((el) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)))
      .toBeLessThanOrEqual(2);

    const railItems = page.locator('[data-slot="preview-rail-item"]');
    await expect(railItems).toHaveCount(totalTurns, { timeout: 10_000 });

    // First click on the LAST rail tick must land on the last user turn, never jumping turns above it.
    const lastUser = page.locator('[data-from="user"]').nth(totalTurns - 1);
    await railItems.nth(totalTurns - 1).click();
    await expect(lastUser).toBeInViewport({ timeout: 5_000 });
    await expect
      .poll(async () => {
        return viewport.evaluate((vp) => {
          const users = vp.querySelectorAll<HTMLElement>('[data-from="user"]');
          const target = users[users.length - 1];
          if (!target) return 9999;
          const vpRect = vp.getBoundingClientRect();
          const tRect = target.getBoundingClientRect();
          const atBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight <= 2;
          if (atBottom && tRect.top >= vpRect.top && tRect.bottom <= vpRect.bottom) return 0;
          return Math.abs(tRect.top - vpRect.top - 12);
        });
      }, { timeout: 5_000 })
      .toBeLessThanOrEqual(20);

    // First click on the FIRST rail tick jumps cleanly to turn 1 and reveals "跳到最新".
    const firstUser = page.locator('[data-from="user"]').first();
    await railItems.first().click();
    await expect(firstUser).toBeInViewport({ timeout: 5_000 });
    await expect
      .poll(async () =>
        viewport.evaluate((vp) => {
          const target = vp.querySelector<HTMLElement>('[data-from="user"]');
          if (!target) return 9999;
          return Math.abs(target.getBoundingClientRect().top - vp.getBoundingClientRect().top - 12);
        }),
      { timeout: 5_000 })
      .toBeLessThanOrEqual(20);

    const scrollToBottomBtn = page.getByTestId("scroll-to-bottom");
    await expect(scrollToBottomBtn).toBeVisible();
    await scrollToBottomBtn.click();
    await expect
      .poll(() => viewport.evaluate((el) => Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)))
      .toBeLessThanOrEqual(2);
    await expect(scrollToBottomBtn).toBeHidden();
  });
});
