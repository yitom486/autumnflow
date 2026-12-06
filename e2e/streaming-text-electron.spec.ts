import { test, expect } from "@playwright/test";
import { launchElectronApp } from "./helpers/launch-electron";

test("tool events keep revealed text and a matching prefix streams only its suffix", async () => {
  const launched = await launchElectronApp();
  const { page } = launched;
  try {
    const prefix = "阶段输出：已经定位消息更新路径，接下来核对工具事件。";
    const suffix = "新增结论：正文应当只追加。";
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15000 });
    await input.fill("E2E_STABLE_TEXT");
    await input.press("Enter");
    const body = page.locator(".acp-md").filter({ hasText: prefix }).first();
    await expect(body).toContainText(prefix, { timeout: 15000 });
    await body.evaluate((node, expected) => {
      const results = { regressions: [] as string[], frames: 0, active: true };
      (window as any).__textStability = results;
      const sample = () => {
        results.frames++;
        if (!node.isConnected || !(node.textContent || "").startsWith(expected)) {
          results.regressions.push(node.isConnected ? (node.textContent || "") : "unmounted");
        }
        if (results.active) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, prefix);
    await expect(body).toContainText(suffix, { timeout: 15000 });
    const result = await page.evaluate(() => {
      const result = (window as any).__textStability;
      result.active = false;
      return { frames: result.frames, regressions: result.regressions };
    });
    expect(result.frames).toBeGreaterThan(10);
    expect(result.regressions).toEqual([]);
  } finally {
    await launched.cleanup();
  }
});

test("a long stream keeps the reader position until jump-to-latest resumes following", async () => {
  const launched = await launchElectronApp();
  const { page } = launched;
  try {
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15000 });
    await input.fill("E2E_LONG_STREAM");
    await input.press("Enter");

    await expect(page.getByText(/长响应前半段完成/)).toBeAttached({ timeout: 15000 });
    const viewport = page.locator('[aria-label="会话消息"]');
    await viewport.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -160, bubbles: true }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll"));
    });

    const before = await viewport.evaluate((element) => ({
      top: element.scrollTop,
      height: element.scrollHeight,
    }));
    await page.getByText(/长响应完成/).waitFor({ state: "attached", timeout: 20000 });
    await page.waitForTimeout(300);
    const after = await viewport.evaluate((element) => ({
      top: element.scrollTop,
      height: element.scrollHeight,
    }));

    expect(after.height).toBeGreaterThan(before.height);
    expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);

    const jump = page.getByRole("button", { name: "跳到最新" });
    await expect(jump).toBeVisible();
    await jump.click();
    await expect.poll(() =>
      viewport.evaluate((element) =>
        Math.max(0, element.scrollHeight - element.scrollTop - element.clientHeight),
      ),
    ).toBeLessThanOrEqual(2);
  } finally {
    await launched.cleanup();
  }
});
