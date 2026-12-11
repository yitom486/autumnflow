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
      window.__textStability! = results;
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
      const result = window.__textStability!;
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

test("switching back to an active streaming session shows existing text immediately with synchronized cursor and zero opacity-0 replay", async () => {
  const launched = await launchElectronApp();
  const { page } = launched;
  try {
    const sidebar = page.locator("aside").first();
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15000 });

    await input.fill("E2E_SWITCH_BACK_LIVE");
    await input.press("Enter");

    const readyMarker = "存量前半段标记_READY";
    const suffixMarker = "增量尾段标记_APPENDED";
    const body = page.locator(".af-streamdown").filter({ hasText: readyMarker }).first();
    await expect(body).toContainText(readyMarker, { timeout: 15000 });

    // Switch away to a fresh draft so the active streaming view unmounts completely.
    await page.getByRole("button", { name: "在 workspace 中新建会话" }).click();
    await expect(body).toHaveCount(0, { timeout: 10000 });
    await page.waitForTimeout(150);

    // Switch back while the turn is still streaming.
    const runningItem = sidebar.locator('[role="treeitem"][aria-level="2"]').first();
    await expect(runningItem.getByLabel("正在运行")).toBeVisible({ timeout: 5000 });
    await runningItem.click();

    const restoredBody = page.locator(".af-streamdown").filter({ hasText: readyMarker }).first();
    await expect(restoredBody).toContainText(readyMarker, { timeout: 5000 });

    // Verify immediately upon re-mount:
    // 1. Zero Streamdown word-stagger replay spans (`data-sd-animate`)
    // 2. Zero invisible (`opacity < 0.99`) text nodes inside the streaming body
    // 3. The blinking ::after caret is aligned with the last visible text line (no blank void gap)
    const visualCheck = await restoredBody.evaluate((node) => {
      const animatedNodes = node.querySelectorAll("[data-sd-animate]").length;
      const hiddenDescendants: string[] = [];
      for (const el of Array.from(node.querySelectorAll("*"))) {
        const opacity = Number.parseFloat(window.getComputedStyle(el).opacity || "1");
        if (opacity < 0.99 && (el.textContent || "").trim().length > 0) {
          hiddenDescendants.push(`${el.tagName}:${opacity}`);
        }
      }
      const lastP = node.querySelector(":scope > div > p:last-child");
      let caretGapPx = 0;
      let caretPresent = false;
      if (lastP) {
        const afterStyle = window.getComputedStyle(lastP, "::after");
        caretPresent = Boolean(afterStyle.content && afterStyle.content !== "none");
        const walker = document.createTreeWalker(lastP, NodeFilter.SHOW_TEXT);
        let lastText: Text | null = null;
        while (walker.nextNode()) {
          const t = walker.currentNode as Text;
          if (t.data.trim().length > 0) lastText = t;
        }
        if (lastText) {
          const range = document.createRange();
          range.setStart(lastText, Math.max(0, lastText.data.length - 1));
          range.setEnd(lastText, lastText.data.length);
          const charRect = range.getBoundingClientRect();
          const pRect = lastP.getBoundingClientRect();
          caretGapPx = Math.abs(pRect.bottom - charRect.bottom);
        }
      }
      return {
        animatedNodes,
        hiddenDescendants,
        caretPresent,
        caretGapPx,
        hasReadyMarker: (node.textContent || "").includes("存量前半段标记_READY"),
      };
    });

    expect(visualCheck.hasReadyMarker).toBe(true);
    expect(visualCheck.animatedNodes).toBe(0);
    expect(visualCheck.hiddenDescendants).toEqual([]);
    expect(visualCheck.caretPresent).toBe(true);
    expect(visualCheck.caretGapPx).toBeLessThanOrEqual(24);

    // Watch every frame while the trailing incremental suffix streams in: existing prefix must never regress.
    await restoredBody.evaluate((node, expected) => {
      const state = { regressions: [] as string[], active: true };
      window.__textStability = { ...state, frames: 0 };
      const tick = () => {
        window.__textStability!.frames++;
        const text = node.textContent || "";
        if (!node.isConnected || !text.includes(expected)) {
          window.__textStability!.regressions.push(node.isConnected ? text.slice(0, 80) : "unmounted");
        }
        if (window.__textStability!.active) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }, readyMarker);

    await expect(restoredBody).toContainText(suffixMarker, { timeout: 15000 });
    const stability = await page.evaluate(() => {
      const res = window.__textStability!;
      res.active = false;
      return { frames: res.frames, regressions: res.regressions };
    });
    expect(stability.regressions).toEqual([]);
  } finally {
    await launched.cleanup();
  }
});

test("heavy structured tool bursts stay windowed and spill oversized object outputs without bloating the renderer", async () => {
  const launched = await launchElectronApp();
  const { page } = launched;
  try {
    const input = page.locator("textarea").first();
    await expect(input).toBeVisible({ timeout: 15000 });

    await input.fill("E2E_HEAVY_TOOLS");
    await input.press("Enter");

    await expect(page.locator(".af-streamdown").filter({ hasText: "HEAVY_TOOLS_DONE" }).first()).toBeVisible({
      timeout: 20000,
    });

    // Open the settled ToolActivityPanel and verify default windowing (latest 30 cards).
    const groupTrigger = page.locator('[data-slot="tool-group-trigger"]').last();
    await groupTrigger.click();

    const cards = page.locator('[data-slot="af-tool-card"]');
    await expect(cards).toHaveCount(30, { timeout: 10000 });

    const showEarlier = page.locator('[data-slot="tool-group-show-earlier"]');
    await expect(showEarlier).toBeVisible();
    await expect(showEarlier).toContainText("15");

    // Expanding shows all 45 cards cleanly.
    await showEarlier.click();
    await expect(cards).toHaveCount(45, { timeout: 10000 });

    // Opening a card proves the oversized structured object rawOutput was spilled to ToolOutputSpool.
    await cards.last().locator('[data-slot="collapsible-trigger"]').click();
    const loadFullBtn = page.getByRole("button", { name: "按需查看完整日志" }).last();
    await expect(loadFullBtn).toBeVisible({ timeout: 10000 });
    await loadFullBtn.click();
    await expect(page.getByText(/heavy-log-line-0:/).first()).toBeVisible({ timeout: 10000 });
  } finally {
    await launched.cleanup();
  }
});
