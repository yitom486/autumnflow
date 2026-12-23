/**
 * Pure session & workspace scoping helpers for AutumnFlow's built-in browser tabs.
 * Shared across Electron main, renderer BrowserPane, and unit tests.
 */
import type { BrowserTabInfo } from "./browser-types";

/**
 * Normalize a workspace path identically across Electron main, server, and renderer:
 * trim, convert backslashes, collapse redundant slashes, strip trailing slash
 * (except root "/" or "c:/"), and lowercase Windows drive letters.
 */
export function normalizeBrowserWorkspace(cwd?: string | null): string {
  if (!cwd) return "";
  let s = cwd.trim().replace(/\\/g, "/");
  if (!s) return "";
  if (s.startsWith("//")) {
    s = "//" + s.slice(2).replace(/\/+/g, "/");
  } else {
    s = s.replace(/\/+/g, "/");
  }
  if (s.length > 1 && s.endsWith("/") && !/^[a-zA-Z]:\/$/.test(s)) {
    s = s.slice(0, -1);
  }
  if (/^[A-Z]:\//.test(s)) {
    s = s[0]!.toLowerCase() + s.slice(1);
  }
  return s;
}

export interface BrowserTabScopeContext {
  conversationId: number | null;
  cwd?: string | null;
  preferredTabId?: string | null;
  globalActiveTabId?: string | null;
}

export interface PartitionedBrowserTabs {
  /** Tabs owned by the active conversation, plus unowned tabs matching the active workspace. */
  scopedTabs: BrowserTabInfo[];
  /** Tabs owned by other conversations or unrelated workspaces. */
  otherTabs: BrowserTabInfo[];
}

export function partitionBrowserTabsByScope(
  tabs: readonly BrowserTabInfo[],
  ctx: Pick<BrowserTabScopeContext, "conversationId" | "cwd">,
): PartitionedBrowserTabs {
  const normCwd = normalizeBrowserWorkspace(ctx.cwd);
  const scopedTabs: BrowserTabInfo[] = [];
  const otherTabs: BrowserTabInfo[] = [];

  for (const tab of tabs) {
    const ownerConv = tab.ownerConversationId ?? null;
    const ownerNormCwd = normalizeBrowserWorkspace(tab.ownerCwd);
    const workspaceCompatible = !ownerNormCwd || !normCwd || ownerNormCwd === normCwd;

    if (ctx.conversationId != null) {
      if (ownerConv === ctx.conversationId || (ownerConv === null && workspaceCompatible)) {
        scopedTabs.push(tab);
      } else {
        otherTabs.push(tab);
      }
    } else if (ownerConv === null && workspaceCompatible) {
      scopedTabs.push(tab);
    } else {
      otherTabs.push(tab);
    }
  }

  return { scopedTabs, otherTabs };
}

export function resolveActiveScopedTab(
  visibleTabs: readonly BrowserTabInfo[],
  ctx: Pick<BrowserTabScopeContext, "conversationId" | "preferredTabId" | "globalActiveTabId">,
): BrowserTabInfo | null {
  if (visibleTabs.length === 0) return null;
  if (ctx.preferredTabId) {
    const preferred = visibleTabs.find((t) => t.tabId === ctx.preferredTabId);
    if (preferred) return preferred;
  }
  if (ctx.globalActiveTabId) {
    const globalMatch = visibleTabs.find((t) => t.tabId === ctx.globalActiveTabId);
    if (globalMatch) return globalMatch;
  }
  if (ctx.conversationId != null) {
    for (let i = visibleTabs.length - 1; i >= 0; i--) {
      if ((visibleTabs[i]!.ownerConversationId ?? null) === ctx.conversationId) {
        return visibleTabs[i]!;
      }
    }
  }
  return visibleTabs[visibleTabs.length - 1] ?? null;
}
