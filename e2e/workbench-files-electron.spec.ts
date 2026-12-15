import { test, expect } from "@playwright/test";
import { launchElectronApp } from "./helpers/launch-electron";

// 工作台的文件树与编辑器：遵循主流 IDE（VS Code / Cursor）行为，默认展示并置灰
// .gitignore 忽略的条目（如 .env / .plan / 构建目录），可通过顶部按钮一键隐藏；
// 点开一个文件要在编辑器里看到内容。
test.describe("workbench file tree", () => {
  test("shows .gitignore'd entries dimmed by default, hides them on toggle, and opens a file", async ({}, info) => {
    const launched = await launchElectronApp({
      workspaceFiles: {
        ".gitignore": "ignored-dir/\n*.log\n",
        "README.md": "# 标题\n\n正文内容\n",
        "src/app.ts": "export const x = 1;\n",
        "ignored-dir/secret.txt": "默认置灰显示\n",
        "debug.log": "默认置灰显示\n",
      },
    });
    const { page } = launched;
    try {
      // 文件树默认收起：把工作台偏好写成展开，再重载让应用读到。
      await page.evaluate(() =>
        localStorage.setItem("acp_workbench_prefs_v1", JSON.stringify({ sidebarOpen: true, fileTreeOpen: true })),
      );
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("data-theme", /.*/, { timeout: 15000 });

      const tree = page.getByRole("tree", { name: "工作区文件" });
      await expect(tree).toBeVisible({ timeout: 20000 });

      // 普通目录与文件在树里
      await expect(tree.getByRole("treeitem", { name: "src" })).toBeVisible({ timeout: 10000 });
      await expect(tree.getByRole("treeitem", { name: "README.md" })).toBeVisible({ timeout: 10000 });

      // 被 .gitignore 忽略的条目默认置灰展示，带忽略提示
      const ignoredDir = tree.getByRole("treeitem", { name: "ignored-dir" });
      const ignoredLog = tree.getByRole("treeitem", { name: "debug.log" });
      await expect(ignoredDir).toBeVisible({ timeout: 10000 });
      await expect(ignoredLog).toBeVisible({ timeout: 10000 });
      await expect(ignoredDir.locator('[title*="已被 .gitignore 忽略"]')).toHaveClass(/opacity-55/);
      await expect(ignoredLog.locator('[title*="已被 .gitignore 忽略"]')).toHaveClass(/opacity-55/);

      // 点击顶部眼睛按钮可隐藏被 .gitignore 忽略的条目
      await page.locator('button[title="隐藏被 .gitignore 忽略的条目"]').click();
      await expect(tree.getByRole("treeitem", { name: "ignored-dir" })).toHaveCount(0, { timeout: 10000 });
      await expect(tree.getByRole("treeitem", { name: "debug.log" })).toHaveCount(0, { timeout: 10000 });
      await expect(tree.getByRole("treeitem", { name: "src" })).toBeVisible({ timeout: 10000 });

      // 点开一个文件，编辑器里能看到内容
      await tree.getByRole("treeitem", { name: "README.md" }).click();
      await expect(page.getByText("正文内容", { exact: false }).first()).toBeVisible({ timeout: 15000 });
    } finally {
      await launched.cleanup();
    }
  });
});
