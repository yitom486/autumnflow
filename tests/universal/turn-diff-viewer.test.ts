import { describe, expect, it, vi, beforeAll } from "vitest";
import React, { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { TurnDiffViewer } from "@/components/assistant/TurnDiffViewer";
import * as universalApi from "@/lib/universal-api";

describe("TurnDiffViewer Component", () => {
  beforeAll(() => {
    if (typeof Element !== "undefined") {
      Element.prototype.animate = () =>
        ({
          onfinish: null,
          oncancel: null,
          finish: () => {},
          cancel: () => {},
          play: () => {},
          pause: () => {},
          reverse: () => {},
          currentTime: 0,
          startTime: 0,
          playbackRate: 1,
          playState: "finished",
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => true,
          ready: Promise.resolve(),
          finished: Promise.resolve(),
        } as unknown as Animation);
    }
  });

  it("renders collapsed single-row bubble review bar by default and expands file list on click", async () => {
    const onOpenChangesModal = vi.fn();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const files = ["src/components/button.tsx", "src/index.ts"];

    await act(async () => {
      root.render(
        h(TurnDiffViewer, {
          files,
          cwd: "/workspace",
          onOpenChangesModal,
        }),
      );
    });

    // Collapsed by default: summary and Review button visible, file rows hidden
    expect(container.textContent).toContain("2 个文件已修改");
    expect(container.textContent).toContain("审查");
    expect(container.textContent).not.toContain("+0");
    expect(container.textContent).not.toContain("−0");
    expect(container.textContent).not.toContain("button.tsx");

    // Clicking Review invokes the turn review modal callback
    const reviewBtn = container.querySelector('[data-slot="turn-diff-review"]') as HTMLButtonElement;
    expect(reviewBtn).not.toBeNull();
    await act(async () => {
      reviewBtn.click();
    });
    expect(onOpenChangesModal).toHaveBeenCalledTimes(1);

    // Clicking trigger expands changed file rows
    const trigger = container.querySelector('[data-slot="turn-diff-trigger"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.click();
    });

    expect(container.textContent).toContain("button.tsx");
    expect(container.textContent).toContain("index.ts");
    expect(container.textContent).toContain("tsx");
    expect(container.textContent).toContain("ts");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("fetches diff and expands FileDiff when file row is clicked", async () => {
    const gitFileSpy = vi.spyOn(universalApi, "gitFile").mockResolvedValue({
      ok: true,
      repo: "/workspace",
      file: "src/button.tsx",
      binary: false,
      truncated: false,
      before: "export const Button = () => <button />;",
      after: "export const Button = () => <button className='btn' />;",
      unified: [
        "--- a/src/button.tsx",
        "+++ b/src/button.tsx",
        "@@ -1,1 +1,1 @@",
        "-export const Button = () => <button />;",
        "+export const Button = () => <button className='btn' />;",
      ].join("\n"),
    } as unknown as Awaited<ReturnType<typeof universalApi.gitFile>>);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        h(TurnDiffViewer, {
          files: ["src/button.tsx"],
          cwd: "/workspace",
          defaultOpen: true,
        }),
      );
    });

    const buttonPill = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("button.tsx"),
    );
    expect(buttonPill).toBeDefined();

    // Click to expand
    await act(async () => {
      buttonPill?.click();
    });

    expect(gitFileSpy).toHaveBeenCalledWith("/workspace", "src/button.tsx");

    // FileDiff should be rendered inline with diff content
    expect(container.textContent).toContain("button className='btn'");
    expect(container.textContent).toContain("+1");
    expect(container.textContent).toContain("−1");

    gitFileSpy.mockRestore();

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("displays precomputed totals while collapsed, reveals per-file stats when expanded, and falls back to inline diffs", async () => {
    const gitFileSpy = vi.spyOn(universalApi, "gitFile").mockResolvedValue({
      ok: true,
      repo: "/workspace",
      file: "src/button.tsx",
      binary: false,
      truncated: false,
      before: "",
      after: "",
      unified: "",
    } as unknown as Awaited<ReturnType<typeof universalApi.gitFile>>);

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        h(TurnDiffViewer, {
          files: ["src/button.tsx"],
          cwd: "/workspace",
          fileSummaries: [
            {
              path: "src/button.tsx",
              status: "modified",
              additions: 3,
              deletions: 1,
              inlineDiffs: [
                {
                  oldText: "const x = 1;",
                  newText: "const x = 2;\nconst y = 3;\nconst z = 4;",
                },
              ],
              unifiedPatches: [],
              editCount: 2,
            },
          ],
        }),
      );
    });

    // Immediate header totals visible even while collapsed
    expect(container.querySelector('[data-slot="turn-diff-totals"]')?.textContent).toContain("+3");
    expect(container.querySelector('[data-slot="turn-diff-totals"]')?.textContent).toContain("−1");
    expect(container.textContent).not.toContain("button.tsx");

    // Expand bar to reveal per-file stats and edit multiplier
    const trigger = container.querySelector('[data-slot="turn-diff-trigger"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    expect(container.querySelector('[data-slot="turn-diff-file-stats"]')?.textContent).toContain("+3");
    expect(container.textContent).toContain("×2");

    // Clicking file expands inline fallback diff even when gitFile returned empty (e.g. already committed)
    const fileBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("button.tsx"),
    );
    await act(async () => {
      fileBtn?.click();
    });
    expect(container.textContent).toContain("const z = 4;");

    gitFileSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
