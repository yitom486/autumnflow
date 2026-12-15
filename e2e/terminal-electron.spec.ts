import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { launchElectronApp } from "./helpers/launch-electron";

test("reload restores the selected terminal and resumes the shell in its changed directory", async () => {
  const { page, userDataDir, cleanup } = await launchElectronApp({
    workspaceFiles: { "nested/README.md": "PTY fixture" },
    env: { ACP_TERMINAL_SHELL: process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh" },
  });
  const terminal = page.getByLabel("终端工作区");
  const review = terminal.getByRole("button", { name: "查看终端目录的 Git 变更" });
  const open = async () => {
    await page.locator('[title^="集成终端"]').first().click();
    await expect(terminal.getByText("PTY", { exact: true }).filter({ visible: true })).toBeVisible({ timeout: 15000 });
  };
  const run = async (command: string, marker: string) => {
    await terminal.locator(".xterm:visible").click();
    await page.keyboard.type(command);
    await page.keyboard.press("Enter");
    await expect
      .poll(() => existsSync(join(userDataDir, "workspace", "nested", marker)), { timeout: 10000 })
      .toBe(true);
  };
  try {
    const root = join(userDataDir, "workspace");
    execFileSync("git", ["init", "-q", "-b", "outer"], { cwd: root });
    execFileSync("git", ["init", "-q", "-b", "inner"], { cwd: join(root, "nested") });
    await open();
    await expect(review).toContainText("outer");
    await terminal.getByLabel("新建终端").click();
    await terminal.getByLabel("重命名终端").click();
    await terminal.getByLabel("终端名称").fill("Build");
    await terminal.getByLabel("终端名称").press("Enter");
    await expect(terminal.getByText("PTY", { exact: true }).filter({ visible: true })).toHaveCount(1);
    await run("cd nested && echo ready > before.txt", "before.txt");
    if (process.platform === "linux") {
      await expect(review).toContainText("inner");
      await review.click();
      await expect(page.getByRole("button", { name: "暂存 before.txt", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await terminal.getByRole("button", { name: "Shell 1", exact: true }).click();
      await expect(review).toContainText("outer");
      await terminal.getByRole("button", { name: "Build", exact: true }).click();
      await expect(review).toContainText("inner");
    }
    // Promote the draft with a live PTY, then open another shell in the same workspace.
    const input = page.getByTestId("composer-input");
    await input.fill("E2E_TERMINAL_OWNER");
    await terminal.locator(".xterm:visible").click();
    await page.keyboard.press("Control+Shift+a");
    await terminal.getByRole("button", { name: "加入对话" }).click();
    await expect(input).toHaveValue("E2E_TERMINAL_OWNER");
    const chip = page.locator("[data-terminal-context]").filter({ hasText: "Build" });
    await chip.getByRole("button", { name: /Build · \d+ 行/ }).first().click();
    await expect(page.getByRole("dialog").locator("pre")).toContainText("before.txt");
    await page.keyboard.press("Escape");
    await input.press("Enter");
    const owner = page.locator("aside").first().locator("[data-session-liveness]").first();
    await expect(owner).toBeVisible();
    await expect(page.locator('[data-from="user"] [data-terminal-context]')).toHaveCount(1);
    await terminal.getByRole("button", { name: "终端状态" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("listitem")).toHaveCount(2);
    await dialog.getByRole("button", { name: "快照加入对话" }).click();
    await expect(page.getByRole("button", { name: "移除 终端状态 · 2 个" })).toBeVisible();
    await expect(terminal.getByRole("button", { name: "Build", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "在 workspace 中新建会话" }).click();
    await expect(page.getByTestId("welcome-runtime-picker")).toBeVisible();
    await expect(terminal).toHaveCount(0);
    await expect(page.locator("[data-terminal-context]")).toHaveCount(0);
    await open();
    await expect(review).toContainText("outer");
    await expect(terminal.getByRole("button", { name: "Build", exact: true })).toHaveCount(0);
    await terminal.locator(".xterm:visible").click();
    await page.keyboard.type("echo separate > separate.txt");
    await page.keyboard.press("Enter");
    await expect.poll(() => existsSync(join(root, "separate.txt"))).toBe(true);
    await owner.click();
    await expect(terminal.getByRole("button", { name: "Build", exact: true })).toBeVisible();
    await run("echo returned > returned.txt", "returned.txt");
    await page.reload();
    await expect(page.locator('[data-from="user"]').first()).toBeVisible();
    await chip.getByRole("button").click();
    await expect(dialog.locator("pre")).toContainText("before.txt");
    await page.keyboard.press("Escape");
    await open();
    await expect(terminal.getByRole("button", { name: "Build", exact: true })).toHaveAttribute("aria-pressed", "true");
    await run("echo resumed > after.txt", "after.txt");
    await expect(review).toContainText(process.platform === "linux" ? "inner" : "outer");
    expect(existsSync(join(userDataDir, "workspace", "after.txt"))).toBe(false);
  } finally {
    await cleanup();
  }
});
