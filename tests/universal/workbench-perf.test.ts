/**
 * 工作台流畅度 P0（文件树预取 / git 合并 / 保存中态）：纯逻辑 + saveTab 接线。
 * fs 层走全局 fetch mock（不断真实网关）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  HOVER_PREFETCH_MS,
  RefreshCoalescer,
  areGitMapsEqual,
  buildGitMaps,
  replaceChildren,
  shouldPrefetchDir,
  shouldRefreshGitForEvents,
} from "@/components/workbench/FileTreePanel";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { saveTab } from "@/lib/workbench-actions";

const realFetch = globalThis.fetch;

beforeEach(() => {
  useWorkbenchStore.setState({ tabs: [], activeId: null });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  useWorkbenchStore.setState({ tabs: [], activeId: null });
});

describe("tree hover prefetch", () => {
  it("only prefetches unloaded dirs", () => {
    expect(HOVER_PREFETCH_MS).toBe(250);
    expect(shouldPrefetchDir({ type: "dir", loaded: false })).toBe(true);
    expect(shouldPrefetchDir({ type: "dir", loaded: true })).toBe(false);
    expect(shouldPrefetchDir({ type: "file" })).toBe(false);
    expect(shouldPrefetchDir(null)).toBe(false);
    expect(shouldPrefetchDir(undefined)).toBe(false);
  });
});

describe("RefreshCoalescer", () => {
  it("runs once, queues overlap, finish reports a rerun", () => {
    const c = new RefreshCoalescer();
    expect(c.begin()).toBe(true);
    expect(c.begin()).toBe(false);
    expect(c.begin()).toBe(false);
    expect(c.finish()).toBe(true); // 期间来过 → 需补跑
    expect(c.begin()).toBe(true);
    expect(c.finish()).toBe(false); // 期间没人来 → 不补跑
  });

  it("recovers after an exception path (finish always resets)", () => {
    const c = new RefreshCoalescer();
    expect(c.begin()).toBe(true);
    expect(c.finish()).toBe(false);
    expect(c.begin()).toBe(true);
  });
});

describe("file tree structural stability & smart git refresh", () => {
  it("preserves exact array references when replaceChildren receives unchanged entries", () => {
    const initial = [
      {
        id: "src",
        name: "src",
        type: "dir" as const,
        children: [{ id: "src/a.ts", name: "a.ts", type: "file" as const, children: null, loaded: false }],
        loaded: true,
      },
      { id: "README.md", name: "README.md", type: "file" as const, children: null, loaded: false },
    ];
    const sameRoot = replaceChildren(initial, "", [
      { id: "src", name: "src", type: "dir", children: [], loaded: false },
      { id: "README.md", name: "README.md", type: "file", children: null, loaded: false },
    ]);
    expect(sameRoot).toBe(initial);

    const sameSub = replaceChildren(initial, "src", [
      { id: "src/a.ts", name: "a.ts", type: "file", children: null, loaded: false },
    ]);
    expect(sameSub).toBe(initial);

    const withNewFile = replaceChildren(initial, "src", [
      { id: "src/a.ts", name: "a.ts", type: "file", children: null, loaded: false },
      { id: "src/b.ts", name: "b.ts", type: "file", children: null, loaded: false },
    ]);
    expect(withNewFile).not.toBe(initial);
    expect(withNewFile[0].children).toHaveLength(2);
  });

  it("compares git maps structurally, handles -unormal directory entries, and skips redundant M-only changes", () => {
    const a = buildGitMaps([
      { path: "src/app.ts", status: "M" },
      { path: "packages/new-dir/", status: "?" },
    ]);
    const b = buildGitMaps([
      { path: "src/app.ts", status: "M" },
      { path: "packages/new-dir/", status: "?" },
    ]);
    expect(areGitMapsEqual(a, b)).toBe(true);
    expect(a.fileMap.get("packages/new-dir")).toBe("?");
    expect(a.dirSet.has("packages/new-dir")).toBe(true);
    expect(a.dirSet.has("packages")).toBe(true);

    // Editing an already-modified file does not need another full git status scan
    expect(shouldRefreshGitForEvents([{ type: "change", path: "src/app.ts" }], a.fileMap)).toBe(false);
    // Editing a clean file or adding/removing any path still triggers git status
    expect(shouldRefreshGitForEvents([{ type: "change", path: "src/clean.ts" }], a.fileMap)).toBe(true);
    expect(shouldRefreshGitForEvents([{ type: "add", path: "src/new.ts" }], a.fileMap)).toBe(true);
  });
});

describe("saveTab saving state", () => {
  it("sets saving during the RTT and clears it on success", async () => {
    const wb = useWorkbenchStore.getState();
    wb.openTab({ id: "a.txt", path: "a.txt", kind: "file", text: "new", savedText: "old", mtimeMs: 1, loading: false });
    let resolveFetch!: (r: Response) => void;
    const spy = vi.fn(() => new Promise<Response>((res) => (resolveFetch = res)));
    globalThis.fetch = spy as unknown as typeof fetch;
    const p = saveTab("D:/r", "a.txt");
    expect(useWorkbenchStore.getState().tabs[0].saving).toBe(true);
    resolveFetch(Response.json({ ok: true, path: "a.txt", size: 3, mtimeMs: 2 }));
    expect(await p).toBe("saved");
    const t = useWorkbenchStore.getState().tabs[0];
    expect(t.saving).toBe(false);
    expect(t.savedText).toBe("new");
    expect(t.mtimeMs).toBe(2);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("coalesces a concurrent save into noop without a second request", async () => {
    const wb = useWorkbenchStore.getState();
    wb.openTab({ id: "b.txt", path: "b.txt", kind: "file", text: "new", savedText: "old", mtimeMs: 1, loading: false });
    wb.patchTab("b.txt", { saving: true });
    const spy = vi.fn(async () => new Response("{}"));
    globalThis.fetch = spy as unknown as typeof fetch;
    expect(await saveTab("D:/r", "b.txt")).toBe("noop");
    expect(spy).not.toHaveBeenCalled();
  });

  it("clears saving on error", async () => {
    const wb = useWorkbenchStore.getState();
    wb.openTab({ id: "c.txt", path: "c.txt", kind: "file", text: "new", savedText: "old", mtimeMs: 1, loading: false });
    globalThis.fetch = (async () => Response.json({ ok: false, error: "boom" }, { status: 500 })) as unknown as typeof fetch;
    expect(await saveTab("D:/r", "c.txt")).toBe("error");
    const t = useWorkbenchStore.getState().tabs[0];
    expect(t.saving).toBe(false);
    expect(t.error).toBe("boom");
  });
});

describe("openFile line jump (搜索结果定位）", () => {
  it("keeps same-named files in different workspaces separate when opening and saving", async () => {
    const { openFile } = await import("@/lib/workbench-actions");
    const spy = vi.fn(async (url: string, init?: RequestInit) =>
      Response.json({ ok: true, text: String(url), mtimeMs: 2 }));
    globalThis.fetch = spy as unknown as typeof fetch;
    await openFile("/one", "a.txt", { pin: true });
    await openFile("/two", "a.txt", { line: 2 });
    const { tabs, patchTab } = useWorkbenchStore.getState();
    expect(tabs).toHaveLength(2);
    expect(tabs[0].id).not.toBe(tabs[1].id);
    patchTab(tabs[0].id, { text: "edited" });
    await saveTab("/two", tabs[0].id);
    expect(JSON.parse(String(spy.mock.calls.at(-1)?.[1]?.body)).cwd).toBe("/one");
  });

  it("patches flashLines on already-open files without refetching", async () => {
    const wb = useWorkbenchStore.getState();
    wb.openTab({ id: "j.txt", path: "j.txt", kind: "file", text: "a\nb\n", savedText: "a\nb\n", mtimeMs: 1, loading: false });
    const spy = vi.fn(async () => new Response("{}"));
    globalThis.fetch = spy as unknown as typeof fetch;
    const { openFile } = await import("@/lib/workbench-actions");
    await openFile("D:/r", "j.txt", { line: 2 });
    expect(spy).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().tabs[0].flashLines).toEqual([2]);
  });

  it("opens binary images/PDF via /raw and revokes blob URLs on closeTab", async () => {
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-img-1");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const fetchSpy = vi.fn(async (url: string) => {
      expect(String(url)).toContain("/api/universal/fs/raw");
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: {
          "content-type": "image/png",
          "x-file-size": "4",
          "x-file-mtime": "1234",
        },
      });
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const { openFile } = await import("@/lib/workbench-actions");
    await openFile("/ws", "assets/diagram.png", { external: true });
    const tab = useWorkbenchStore.getState().tabs[0];
    expect(tab.view).toBe("media");
    expect(tab.mediaUrl).toBe("blob:test-img-1");
    expect(tab.mimeType).toBe("image/png");
    expect(tab.external).toBe(true);

    useWorkbenchStore.getState().closeTab(tab.id);
    expect(revokeSpy).toHaveBeenCalledWith("blob:test-img-1");
    createSpy.mockRestore();
    revokeSpy.mockRestore();
  });
});

describe("viewOf rich file defaults and MessageFileLink targets", () => {
  it("routes md, html, svg, images, pdf, ipynb, and source files to proper views", async () => {
    const { viewOf } = await import("@/components/workbench/EditorPane");
    const base = {
      id: "t",
      path: "a.ts",
      kind: "file" as const,
      text: "",
      savedText: "",
      mtimeMs: 1,
      preview: true,
    };
    expect(viewOf({ ...base, path: "README.md" })).toBe("preview");
    expect(viewOf({ ...base, path: "report.html" })).toBe("preview");
    expect(viewOf({ ...base, path: "page.htm" })).toBe("preview");
    expect(viewOf({ ...base, path: "arch.svg" })).toBe("preview");
    expect(viewOf({ ...base, path: "photo.png" })).toBe("media");
    expect(viewOf({ ...base, path: "manual.pdf" })).toBe("media");
    expect(viewOf({ ...base, path: "exp.ipynb" })).toBe("notebook");
    expect(viewOf({ ...base, path: "main.ts" })).toBe("source");
  });

  it("renders workspace, external sibling, and blocked system links safely", async () => {
    const React = await import("react");
    const { act } = React;
    const { createTestRoot, cleanupTestRoots } = await import("../helpers/react-root");
    const { MessageFileContext, MessageFileLink } = await import("@/components/assistant/MessageFiles");
    const { el, root } = createTestRoot();
    try {
      await act(async () => {
        root.render(
          React.createElement(
            MessageFileContext.Provider,
            { value: { cwd: "/home/u/projects/go/cardpool-orchestra" } },
            React.createElement(
              "div",
              null,
              React.createElement(MessageFileLink, { value: "docs/a.md", children: "内部文档" }),
              React.createElement(MessageFileLink, {
                value: "../cardpool-docs/tools/mcu/B16.md",
                children: "关联文档",
              }),
              React.createElement(MessageFileLink, { value: "file:///etc/passwd", children: "系统文件" }),
            ),
          ),
        );
      });
      expect(el.querySelector('[data-file-reference="docs/a.md"]')?.textContent).toContain("内部文档");
      expect(
        el.querySelector('[data-external-file-reference="/home/u/projects/go/cardpool-docs/tools/mcu/B16.md"]')
          ?.textContent,
      ).toContain("关联文档");
      const blocked = Array.from(el.querySelectorAll("span")).find((s) => s.textContent === "系统文件");
      expect(blocked).toBeTruthy();
      expect(el.querySelector("a")).toBeNull();
    } finally {
      cleanupTestRoots();
    }
  });
});
