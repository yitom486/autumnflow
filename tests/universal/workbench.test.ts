import { describe, expect, it, beforeEach } from "vitest";
import { changedLines } from "../../src/lib/fs-api";
import { matchesKey, registerCommands, runCommand, listCommands } from "../../src/lib/commands";
import {
  BROWSER_TAB_ID,
  useWorkbenchStore,
  isDirty,
} from "../../src/stores/useWorkbenchStore";
import { buildGitMaps } from "../../src/components/workbench/FileTreePanel";

describe("changedLines", () => {
  it("reports inserted and modified lines in the new text (1-based)", () => {
    expect(changedLines("a\nb\nc", "a\nB\nc")).toEqual([2]);
    expect(changedLines("a\nc", "a\nb\nc")).toEqual([2]);
    expect(changedLines("a\nb\nc", "a\nc")).toEqual([]);
    expect(changedLines("", "x\ny")).toEqual([1, 2]);
    expect(changedLines("a\r\nb\r\nc", "a\nb\nc")).toEqual([]);
  });
});

describe("command registry", () => {
  it("runs registered commands, hides hidden ones, unregisters", async () => {
    let ran: unknown = null;
    const off = registerCommands([
      { id: "t.a", title: "A", run: (p) => { ran = p; } },
      { id: "t.hidden", title: "H", hidden: true, run: () => { ran = "h"; } },
      { id: "t.off", title: "Off", when: () => false, run: () => { ran = "off"; } },
    ]);
    expect(await runCommand("t.a", 42)).toBe(true);
    expect(ran).toBe(42);
    expect(await runCommand("t.hidden")).toBe(true);
    expect(await runCommand("t.off")).toBe(false);
    expect(listCommands().map((c) => c.id)).toEqual(expect.arrayContaining(["t.a"]));
    expect(listCommands().map((c) => c.id)).not.toContain("t.hidden");
    off();
    expect(await runCommand("t.a")).toBe(false);
  });
  it("matches key descriptors (Ctrl = Cmd on mac)", () => {
    const ev = (o: Partial<KeyboardEvent>) => ({ key: "p", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...o });
    expect(matchesKey(ev({ key: "P", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+P", false)).toBe(true);
    expect(matchesKey(ev({ key: "p", metaKey: true, shiftKey: true }), "Ctrl+Shift+P", true)).toBe(true);
    expect(matchesKey(ev({ key: "p", ctrlKey: true }), "Ctrl+Shift+P", false)).toBe(false);
    expect(matchesKey(ev({ key: "s", ctrlKey: true }), "Ctrl+S", false)).toBe(true);
  });
});

describe("workbench tabs", () => {
  beforeEach(() => useWorkbenchStore.setState({ tabs: [], activeId: null }));
  const base = { kind: "file" as const, text: "x", savedText: "x", mtimeMs: 1 };
  it("a new preview replaces the previous clean preview; pinned tabs stay", () => {
    const s = useWorkbenchStore.getState();
    s.openTab({ ...base, id: "a", path: "a" });
    s.openTab({ ...base, id: "b", path: "b" });
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["b"]);
    s.pinTab("b");
    s.openTab({ ...base, id: "c", path: "c" });
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["b", "c"]);
    expect(useWorkbenchStore.getState().activeId).toBe("c");
  });
  it("dirty previews are not replaced; closeAll keeps dirty tabs", () => {
    const s = useWorkbenchStore.getState();
    s.openTab({ ...base, id: "a", path: "a" });
    s.patchTab("a", { text: "changed" });
    expect(isDirty(useWorkbenchStore.getState().tabs[0])).toBe(true);
    s.openTab({ ...base, id: "b", path: "b" });
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["a", "b"]);
    s.closeAll();
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["a"]);
  });
  it("closing the active tab activates a neighbour", () => {
    const s = useWorkbenchStore.getState();
    for (const id of ["a", "b", "c"]) s.openTab({ ...base, id, path: id, preview: false });
    s.setActive("b");
    s.closeTab("b");
    expect(useWorkbenchStore.getState().activeId).toBe("c");
  });
  it("does not treat CRLF vs LF differences as dirty", () => {
    const s = useWorkbenchStore.getState();
    s.openTab({ ...base, id: "crlf", path: "crlf", text: "line1\nline2\n", savedText: "line1\r\nline2\r\n" });
    const tab = useWorkbenchStore.getState().tabs[0];
    expect(isDirty(tab)).toBe(false);
    s.patchTab("crlf", { text: "line1\nline2_modified\n" });
    expect(isDirty(useWorkbenchStore.getState().tabs[0])).toBe(true);
  });

  it("isolates open tabs and fileTreeOpen per workspace and restores snapshots on switch back", () => {
    useWorkbenchStore.setState({
      activeWorkspaceKey: "__default__",
      workspaceTabs: {},
      tabs: [],
      activeId: null,
      fileTreeOpen: false,
      defaultFileTreeOpen: false,
      fileTreeByWorkspace: {},
    });

    const store = useWorkbenchStore.getState();
    store.setActiveWorkspace("/repo/alhazen-study");
    store.setFileTreeOpen(true);
    store.openTab({ ...base, id: "alhazen-readme", path: "README.md", text: "edited", preview: false });
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["alhazen-readme"]);
    expect(useWorkbenchStore.getState().fileTreeOpen).toBe(true);

    // Switch to another workspace: untouched workspace starts clean (no leaked tabs, file tree collapsed)
    store.setActiveWorkspace("/repo/simhub-mdd");
    expect(useWorkbenchStore.getState().tabs).toEqual([]);
    expect(useWorkbenchStore.getState().activeId).toBeNull();
    expect(useWorkbenchStore.getState().fileTreeOpen).toBe(false);

    // Async patch for the previous workspace's tab lands in background bucket without leaking here
    store.patchTab("alhazen-readme", { text: "async-updated", mtimeMs: 99 });
    expect(useWorkbenchStore.getState().tabs).toEqual([]);

    // Switch back: original tabs, dirty state, async patch, and file tree state are restored
    store.setActiveWorkspace("/repo/alhazen-study");
    expect(useWorkbenchStore.getState().fileTreeOpen).toBe(true);
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["alhazen-readme"]);
    expect(useWorkbenchStore.getState().tabs[0]?.text).toBe("async-updated");
    expect(useWorkbenchStore.getState().tabs[0]?.mtimeMs).toBe(99);
    expect(useWorkbenchStore.getState().activeId).toBe("alhazen-readme");
  });

  it("routes agent browser opens to the originating workspace/conversation without hijacking the active view", () => {
    useWorkbenchStore.setState({
      activeWorkspaceKey: "__default__",
      workspaceTabs: {},
      browserTabByConversation: {},
      pendingBrowserByConversation: {},
      tabs: [],
      activeId: null,
      fileTreeOpen: false,
      defaultFileTreeOpen: false,
      fileTreeByWorkspace: {},
    });

    const store = useWorkbenchStore.getState();
    store.setActiveWorkspace("/repo/alhazen-study");
    store.openTab({ ...base, id: "alhazen-doc", path: "README.md", preview: false });

    // 1. Background agent in another workspace (/repo/montree-chat, conv 42) opens browser:
    // active workspace (/repo/alhazen-study) must stay untouched on README.md.
    store.openBrowserTab({
      cwd: "/repo/montree-chat",
      conversationId: 42,
      tabId: "btab-42",
      activeConversationId: 10,
      fromAgent: true,
    });
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual(["alhazen-doc"]);
    expect(useWorkbenchStore.getState().activeId).toBe("alhazen-doc");
    expect(useWorkbenchStore.getState().browserTabByConversation["42"]).toBe("btab-42");

    // Switching to /repo/montree-chat immediately shows its pre-attached browser tab.
    store.setActiveWorkspace("/repo/montree-chat");
    expect(useWorkbenchStore.getState().tabs.map((t) => t.id)).toEqual([BROWSER_TAB_ID]);
    expect(useWorkbenchStore.getState().activeId).toBe(BROWSER_TAB_ID);

    // 2. Two conversations in the SAME workspace: viewing conv 43 on App.tsx while
    // background conv 44 calls browser_open must NOT hijack conv 43's active editor tab.
    store.openTab({ ...base, id: "montree-app", path: "App.tsx", preview: false });
    expect(useWorkbenchStore.getState().activeId).toBe("montree-app");

    store.openBrowserTab({
      cwd: "/repo/montree-chat",
      conversationId: 44,
      tabId: "btab-44",
      activeConversationId: 43,
      fromAgent: true,
    });
    expect(useWorkbenchStore.getState().activeId).toBe("montree-app");
    expect(useWorkbenchStore.getState().browserTabByConversation["44"]).toBe("btab-44");
    expect(useWorkbenchStore.getState().pendingBrowserByConversation["44"]).toBe(true);

    // Once the user switches to conv 44, its pending browser tab surfaces cleanly.
    store.consumePendingBrowserForConversation(44);
    expect(useWorkbenchStore.getState().activeId).toBe(BROWSER_TAB_ID);
    expect(useWorkbenchStore.getState().pendingBrowserByConversation["44"]).toBeUndefined();
  });

  it("ref-counts browser occlusion overlays without dropping below zero", () => {
    const store = useWorkbenchStore.getState();
    expect(store.browserOcclusionCount).toBe(0);
    store.pushBrowserOcclusion();
    store.pushBrowserOcclusion();
    expect(useWorkbenchStore.getState().browserOcclusionCount).toBe(2);
    store.popBrowserOcclusion();
    expect(useWorkbenchStore.getState().browserOcclusionCount).toBe(1);
    store.popBrowserOcclusion();
    store.popBrowserOcclusion();
    expect(useWorkbenchStore.getState().browserOcclusionCount).toBe(0);
  });
});

describe("git badges", () => {
  it("maps files and marks ancestor dirs, honouring a repo sub-folder prefix", () => {
    const m = buildGitMaps([{ path: "pkg/src/a.ts", status: "M" }, { path: "other/b.ts", status: "?" }], "pkg/");
    expect(m.fileMap.get("src/a.ts")).toBe("M");
    expect(m.fileMap.has("other/b.ts")).toBe(false);
    expect(m.dirSet.has("src")).toBe(true);
  });
});
