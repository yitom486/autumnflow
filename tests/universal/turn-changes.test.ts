import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement as h, type ComponentProps } from "react";
import { cleanupTestRoots, createTestRoot, waitForText } from "../helpers/react-root";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TurnChanges } from "@/components/assistant/TurnChanges";

const realFetch = globalThis.fetch;
const realConfirm = globalThis.confirm;
const testGlobal = globalThis as typeof globalThis & { __calls: string[] };

function jsonResponse(data: unknown): Response {
  return { ok: true, json: async () => data } as unknown as Response;
}

beforeEach(() => {
  testGlobal.__calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    testGlobal.__calls.push(`${init?.method || "GET"} ${url}`);
    const u = url;
    const json = jsonResponse;
    if (u.includes("/git/status")) {
      return json({ ok: true, repo: "D:/repo", branch: "main", files: [{ path: "a.ts", status: "M", staged: false }] });
    }
    if (u.includes("/fs/read")) return json({ ok: true, text: "user\nagent\n", mtimeMs: 42 });
    if (u.includes("/fs/write")) {
      expect(JSON.parse(String(init?.body))).toEqual({
        cwd: "D:/repo",
        path: "a.ts",
        text: "user\n",
        baseMtimeMs: 42,
        force: false,
      });
      return json({ ok: true });
    }
    throw new Error("unexpected fetch: " + u);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await cleanupTestRoots();
  globalThis.fetch = realFetch;
  globalThis.confirm = realConfirm;
  vi.restoreAllMocks();
});

async function renderTurnChanges(props: ComponentProps<typeof TurnChanges>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { el, root } = createTestRoot();
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, h(TurnChanges, props)));
  });
  return el;
}

describe("TurnChanges (per-turn revert)", () => {
  it("lists files with git status and reverts one by one", async () => {
    globalThis.confirm = () => true;
    const el = await renderTurnChanges({
      open: true,
      onClose: () => {},
      cwd: "D:/repo",
      files: ["a.ts", "b.ts"],
      edits: new Map([["a.ts", [{ before: "user\n", after: "user\nagent\n" }]]]),
    });
    expect(el.innerHTML).toContain("a.ts");
    expect(el.innerHTML).toContain("b.ts");
    await waitForText(el, "修改");
    expect(el.textContent).not.toContain("撤销本轮");
    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[title="在当前弹窗内查看 Diff"]')!.click();
    });
    const revertBtn = Array.from(el.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("撤销本轮")
    );
    expect(revertBtn).toBeTruthy();
    await act(async () => {
      (revertBtn as HTMLElement).click();
    });
    await waitForText(el, "已撤销本轮修改 · a.ts");
    expect(testGlobal.__calls.join("\n")).toContain("POST");
    expect(testGlobal.__calls.join("\n")).not.toContain("/git/restore");
    expect(testGlobal.__calls.join("\n")).toContain("/fs/write");
  });

  it("hides revert actions outside a git repo", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/git/status")) {
        return jsonResponse({ ok: false, error: "该目录不是 git 仓库" });
      }
      throw new Error("unexpected fetch: " + url);
    }) as unknown as typeof fetch;
    const el = await renderTurnChanges({
      open: true, onClose: () => {}, cwd: "D:/plain", files: ["a.ts"],
    });
    expect(el.innerHTML).toContain("a.ts");
    await waitForText(el, "未能读取 Git 状态");
    expect(
      Array.from(el.querySelectorAll("button")).filter((b) => b.textContent?.includes("撤销本轮")).length
    ).toBe(0);
  });
});
