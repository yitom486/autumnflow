/**
 * Frame tree flattening, frame query matching (`index` / `name` / `url` / `frameId`),
 * and proxy route display formatting for AutumnFlow's built-in browser.
 */
import type { BrowserFrameInfo, BrowserProxyMode } from "../../shared/browser-types";

export interface CdpFrameNode {
  id: string;
  parentId?: string;
  name?: string;
  url?: string;
}

export interface CdpFrameTree {
  frame: CdpFrameNode;
  childFrames?: CdpFrameTree[];
}

export interface FlattenedFrameTree {
  mainFrameId: string;
  frames: BrowserFrameInfo[];
  parentById: Map<string, string>;
}

/** Flatten all child iframes in pre-order (excluding the top-level main frame). */
export function flattenChildFrames(root: CdpFrameTree | undefined): FlattenedFrameTree {
  if (!root?.frame?.id) {
    return { mainFrameId: "", frames: [], parentById: new Map() };
  }
  const mainFrameId = root.frame.id;
  const frames: BrowserFrameInfo[] = [];
  const parentById = new Map<string, string>();
  let idx = 0;

  const walk = (node: CdpFrameTree, parentId: string): void => {
    for (const child of node.childFrames ?? []) {
      if (!child?.frame?.id) continue;
      const fid = child.frame.id;
      parentById.set(fid, parentId);
      frames.push({
        index: ++idx,
        frameId: fid,
        name: (child.frame.name || "").trim(),
        url: (child.frame.url || "").trim(),
        parentFrameId: parentId,
      });
      walk(child, fid);
    }
  };
  walk(root, mainFrameId);

  return { mainFrameId, frames, parentById };
}

/**
 * Resolve a user/agent frame selector against flattened child frames.
 * Supports:
 * - exact CDP `frameId`
 * - 1-based numeric index (`"1"`, `"2"`, ...)
 * - exact `name` (case-insensitive)
 * - substring match on `name` or `url` (case-insensitive)
 */
export function resolveFrameQuery(
  frames: readonly BrowserFrameInfo[],
  query: string,
): BrowserFrameInfo | null {
  const q = query.trim();
  if (!q || frames.length === 0) return null;

  const exactId = frames.find((f) => f.frameId === q);
  if (exactId) return exactId;

  if (/^\d+$/.test(q)) {
    const num = Number.parseInt(q, 10);
    const byIdx = frames.find((f) => f.index === num);
    if (byIdx) return byIdx;
  }

  const lower = q.toLowerCase();
  const exactName = frames.find((f) => f.name && f.name.toLowerCase() === lower);
  if (exactName) return exactName;

  const partialName = frames.find((f) => f.name && f.name.toLowerCase().includes(lower));
  if (partialName) return partialName;

  const partialUrl = frames.find((f) => f.url && f.url.toLowerCase().includes(lower));
  if (partialUrl) return partialUrl;

  return null;
}

/** Format Electron `session.resolveProxy(...)` output into a concise human-readable label. */
export function formatProxySummary(rawResolved: string, mode: BrowserProxyMode): string {
  if (mode === "direct") return "直连";
  const trimmed = (rawResolved || "").trim();
  if (!trimmed || /^DIRECT$/i.test(trimmed)) return "系统默认 (直连)";
  const firstRule = trimmed.split(";")[0]?.trim() || trimmed;
  const proxyMatch = /^(?:PROXY|HTTPS|SOCKS5?|HTTP)\s+(.+)$/i.exec(firstRule);
  if (proxyMatch?.[1]) {
    return `系统代理 (${proxyMatch[1].trim()})`;
  }
  return `系统代理 (${firstRule})`;
}
