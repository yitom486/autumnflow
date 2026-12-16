/**
 * Low-token Accessibility Tree (AXTree) snapshot formatter and URL guard
 * for AutumnFlow's native browser automation.
 *
 * Compiles raw CDP `Accessibility.getFullAXTree` nodes into a compact YAML-like
 * outline with short element refs (`e1`, `e2`, ...) so AI agents can inspect
 * and drive pages at 10x-20x lower token cost than per-step screenshots or HTML.
 */

export interface CdpAxValue {
  type?: string;
  value?: unknown;
}

export interface CdpAxProperty {
  name: string;
  value?: CdpAxValue;
}

export interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  value?: CdpAxValue;
  description?: CdpAxValue;
  properties?: CdpAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface AxRefTarget {
  ref: string;
  backendDOMNodeId: number;
  role: string;
  name: string;
}

export interface BuiltAxSnapshot {
  snapshot: string;
  refMap: Record<string, AxRefTarget>;
  refCount: number;
  truncated: boolean;
}

export interface BuildAxSnapshotOptions {
  interactiveOnly?: boolean;
  maxNodes?: number;
  maxChars?: number;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "spinbutton",
  "treeitem",
  "summary",
]);

const SEMANTIC_ROLES = new Set([
  "RootWebArea",
  "document",
  "main",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "region",
  "search",
  "form",
  "dialog",
  "alertdialog",
  "alert",
  "status",
  "heading",
  "article",
  "list",
  "listitem",
  "table",
  "row",
  "cell",
  "columnheader",
  "rowheader",
  "img",
  "figure",
  "code",
  "StaticText",
]);

const SKIP_CONTAINER_ROLES = new Set([
  "none",
  "presentation",
  "generic",
  "InlineTextBox",
  "LineBreak",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
]);

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

export function validateBrowserUrl(rawUrl: string): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "URL cannot be empty." };
  }
  if (trimmed === "about:blank") {
    return { ok: true, url: "about:blank" };
  }

  let candidate = trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(candidate)) {
    candidate = `http://${candidate}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: `Invalid URL: ${rawUrl}` };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return {
      ok: false,
      error: `Blocked protocol "${parsed.protocol}". Only http:, https:, and about:blank are allowed.`,
    };
  }

  return { ok: true, url: parsed.toString() };
}

function cleanText(raw: unknown, maxLen = 140): string {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function getPropValue(node: CdpAxNode, propName: string): unknown {
  if (!node.properties) return undefined;
  for (const prop of node.properties) {
    if (prop.name === propName) return prop.value?.value;
  }
  return undefined;
}

function escapeQuote(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function buildAxSnapshot(
  nodes: readonly CdpAxNode[],
  options: BuildAxSnapshotOptions = {},
): BuiltAxSnapshot {
  const interactiveOnly = options.interactiveOnly === true;
  const maxNodes = Math.max(20, Math.min(options.maxNodes ?? 240, 600));
  const maxChars = Math.max(2_000, Math.min(options.maxChars ?? 14_000, 40_000));

  if (!nodes.length) {
    return { snapshot: "(empty page)", refMap: {}, refCount: 0, truncated: false };
  }

  const byId = new Map<string, CdpAxNode>();
  const childSet = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    if (node.childIds) {
      for (const cid of node.childIds) childSet.add(cid);
    }
  }

  const roots = nodes.filter((n) => !childSet.has(n.nodeId));
  const entryRoots = roots.length > 0 ? roots : [nodes[0]!];

  const lines: string[] = [];
  const refMap: Record<string, AxRefTarget> = {};
  let refSeq = 0;
  let emittedNodes = 0;
  let totalChars = 0;
  let truncated = false;
  const visited = new Set<string>();

  const pushLine = (line: string): boolean => {
    if (emittedNodes >= maxNodes || totalChars + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    emittedNodes += 1;
    totalChars += line.length + 1;
    return true;
  };

  const walk = (nodeId: string, depth: number, parentName: string): void => {
    if (truncated || visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;

    const role = typeof node.role?.value === "string" ? node.role.value : "";
    const name = cleanText(node.name?.value, 140);
    const val = cleanText(node.value?.value, 100);
    const isInteractive = INTERACTIVE_ROLES.has(role);
    const isSemantic = SEMANTIC_ROLES.has(role);

    if (node.ignored || SKIP_CONTAINER_ROLES.has(role)) {
      if (node.childIds) {
        for (const cid of node.childIds) {
          walk(cid, depth, parentName);
          if (truncated) return;
        }
      }
      return;
    }

    // RootWebArea just passes through its children at depth 0
    if (role === "RootWebArea" || role === "document") {
      if (node.childIds) {
        for (const cid of node.childIds) {
          walk(cid, depth, name || parentName);
          if (truncated) return;
        }
      }
      return;
    }

    // Deduplicate StaticText identical to its parent's accessible name
    if (role === "StaticText") {
      if (interactiveOnly || !name || name === parentName) {
        return;
      }
      const indent = "  ".repeat(Math.min(depth, 8));
      pushLine(`${indent}- text: "${escapeQuote(name)}"`);
      return;
    }

    const shouldEmit = isInteractive || (!interactiveOnly && isSemantic && (Boolean(name) || Boolean(val) || role === "dialog" || role === "alert" || role === "form" || role === "navigation" || role === "main"));

    let nextDepth = depth;
    let nextParentName = parentName;

    if (shouldEmit) {
      const attrs: string[] = [];

      if (isInteractive && typeof node.backendDOMNodeId === "number") {
        const ref = `e${++refSeq}`;
        refMap[ref] = {
          ref,
          backendDOMNodeId: node.backendDOMNodeId,
          role,
          name,
        };
        attrs.push(`ref=${ref}`);
      } else if (role === "heading") {
        const level = getPropValue(node, "level");
        if (typeof level === "number") attrs.push(`level=${level}`);
      }

      if (val && val !== name) attrs.push(`value="${escapeQuote(val)}"`);
      const checked = getPropValue(node, "checked");
      if (checked === "true" || checked === true) attrs.push("checked");
      else if (checked === "mixed") attrs.push("checked=mixed");
      if (getPropValue(node, "disabled") === true) attrs.push("disabled");
      if (getPropValue(node, "selected") === true) attrs.push("selected");
      const expanded = getPropValue(node, "expanded");
      if (expanded === true) attrs.push("expanded");
      else if (expanded === false) attrs.push("collapsed");
      if (getPropValue(node, "focused") === true) attrs.push("focused");
      if (getPropValue(node, "required") === true) attrs.push("required");

      const indent = "  ".repeat(Math.min(depth, 8));
      const labelPart = name ? ` "${escapeQuote(name)}"` : "";
      const attrPart = attrs.length > 0 ? ` [${attrs.join(" ")}]` : "";
      const ok = pushLine(`${indent}- ${role}${labelPart}${attrPart}`);
      if (!ok) return;

      nextDepth = depth + 1;
      nextParentName = name || parentName;
    }

    // For leaf interactive controls like buttons/links/textboxes, skip redundant inner StaticText children
    const skipInnerStaticText = isInteractive && Boolean(name);
    if (node.childIds) {
      for (const cid of node.childIds) {
        const child = byId.get(cid);
        if (skipInnerStaticText && child?.role?.value === "StaticText") continue;
        walk(cid, nextDepth, nextParentName);
        if (truncated) return;
      }
    }
  };

  for (const root of entryRoots) {
    walk(root.nodeId, 0, "");
    if (truncated) break;
  }

  if (truncated) {
    lines.push("  … (snapshot truncated for token budget; narrow scope or scroll)");
  }

  return {
    snapshot: lines.length > 0 ? lines.join("\n") : "(no accessible elements)",
    refMap,
    refCount: refSeq,
    truncated,
  };
}
