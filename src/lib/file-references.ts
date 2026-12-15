import type { Element, Root, RootContent } from "hast";
import { relativeToWorkspace } from "./composer-drop";

export interface FileLocation {
  path: string;
  line?: number;
}

export interface FileReferenceContext {
  cwd: string;
  currentFilePath?: string | null;
  extraRoots?: readonly string[];
}

export type ResolvedFileReference =
  | { kind: "workspace"; cwd: string; path: string; line?: number; anchor?: string }
  | { kind: "external"; cwd: string; path: string; absPath: string; line?: number; anchor?: string };

const UNIX_SYSTEM_DIRS = [
  "/etc",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/usr",
];

const WIN_SYSTEM_DIRS = [
  "c:/windows",
  "c:/program files",
  "c:/program files (x86)",
  "c:/programdata",
];

function stripTrailingSlash(p: string): string {
  if (p === "/" || /^[a-z]:\/$/i.test(p)) return p;
  return p.replace(/\/+$/, "");
}

function normalizeAbsolutePath(raw: string): string | null {
  const s = raw.replace(/\\/g, "/");
  let prefix = "";
  let rest = s;
  const winDrive = /^([a-z]:)\/(.*)$/i.exec(s);
  if (winDrive) {
    prefix = `${winDrive[1]}/`;
    rest = winDrive[2];
  } else if (s.startsWith("/")) {
    prefix = "/";
    rest = s.slice(1);
  } else {
    return null;
  }

  const stack: string[] = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return prefix + stack.join("/");
}

function posixDirname(p: string): string {
  const norm = stripTrailingSlash(p.replace(/\\/g, "/"));
  if (norm === "/" || /^[a-z]:\/?$/i.test(norm)) return norm.endsWith("/") ? norm : `${norm}/`;
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  const dir = norm.slice(0, idx);
  return /^[a-z]:$/i.test(dir) ? `${dir}/` : dir;
}

function posixBasename(p: string): string {
  const norm = stripTrailingSlash(p.replace(/\\/g, "/"));
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function joinNormalized(base: string, rel: string): string {
  const cleanBase = stripTrailingSlash(base.replace(/\\/g, "/"));
  const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRel) return cleanBase;
  return cleanBase.endsWith("/") ? `${cleanBase}${cleanRel}` : `${cleanBase}/${cleanRel}`;
}

/** Reject filesystem roots, OS system directories, and app install paths. */
export function isDangerousLocalPath(absPath: string): boolean {
  const norm = normalizeAbsolutePath(absPath);
  if (!norm) return true;
  if (norm === "/" || /^[a-z]:\/?$/i.test(norm)) return true;

  const lower = norm.toLowerCase();
  if (
    lower.includes("appdata/local/programs/autumnflow") ||
    lower.includes("program files/autumnflow") ||
    lower.includes("program files (x86)/autumnflow")
  ) {
    return true;
  }

  for (const dir of UNIX_SYSTEM_DIRS) {
    if (norm === dir || norm.startsWith(`${dir}/`)) return true;
  }
  for (const dir of WIN_SYSTEM_DIRS) {
    if (lower === dir || lower.startsWith(`${dir}/`)) return true;
  }
  return false;
}

function extractLocationSuffix(raw: string): { path: string; line?: number; anchor?: string } {
  const lineMatch = raw.match(locationSuffix);
  if (lineMatch) {
    const line = Number(lineMatch[1] ?? lineMatch[2]);
    return {
      path: raw.slice(0, -lineMatch[0].length),
      ...(line && Number.isSafeInteger(line) ? { line } : {}),
    };
  }
  const hashIdx = raw.indexOf("#");
  if (hashIdx > 0) {
    const anchor = raw.slice(hashIdx + 1).trim();
    return {
      path: raw.slice(0, hashIdx),
      ...(anchor ? { anchor } : {}),
    };
  }
  return { path: raw };
}

/**
 * Resolve a local file reference against the active workspace, current opened file,
 * and known workspace roots (e.g. `additionalDirectories`, `recentWorkspaces`),
 * falling back to safe sibling/external local paths when outside the active root.
 */
export function resolveFileReference(
  raw: string,
  ctx: FileReferenceContext,
): ResolvedFileReference | null {
  const cwd = ctx.cwd ? stripTrailingSlash(ctx.cwd.replace(/\\/g, "/")) : "";
  if (!cwd) return null;

  let path = raw.trim().replace(/^@/, "").replace(/\\/g, "/");
  if (!path || path.startsWith("#")) return null;
  if (/^file:\/\//i.test(path)) {
    if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(path)) return null;
    path = path.replace(/^file:\/\/(?:localhost)?/i, "");
  }
  try {
    path = decodeURIComponent(path).replace(/\\/g, "/");
  } catch {
    return null;
  }

  const parsed = extractLocationSuffix(path);
  path = parsed.path.replace(/^\/([a-z]:\/)/i, "$1");
  if (!path || /[\u0000-\u001f?#]/.test(path) || path.startsWith("//")) return null;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) return null;

  const isAbs = /^(?:[a-z]:)?\//i.test(path);
  const currentDir = ctx.currentFilePath
    ? posixDirname(joinNormalized(cwd, ctx.currentFilePath.replace(/^\/+/, "")))
    : cwd;
  const rawAbs = isAbs ? path : joinNormalized(currentDir || cwd, path);
  const absPath = normalizeAbsolutePath(rawAbs);
  if (!absPath || isDangerousLocalPath(absPath)) return null;

  const extraSuffix = {
    ...(parsed.line ? { line: parsed.line } : {}),
    ...(parsed.anchor ? { anchor: parsed.anchor } : {}),
  };

  const inActive = relativeToWorkspace(cwd, absPath);
  if (inActive) {
    if (inActive.split("/").some((s) => !s || s === ".." || s === ".")) return null;
    return { kind: "workspace", cwd, path: inActive, ...extraSuffix };
  }
  if (inActive === "") return null;

  if (ctx.extraRoots && ctx.extraRoots.length > 0) {
    const candidates = ctx.extraRoots
      .map((r) => stripTrailingSlash(r.replace(/\\/g, "/")))
      .filter((r) => r && r !== cwd && !isDangerousLocalPath(r))
      .sort((a, b) => b.length - a.length);
    for (const root of candidates) {
      const rel = relativeToWorkspace(root, absPath);
      if (rel && !rel.split("/").some((s) => !s || s === ".." || s === ".")) {
        return { kind: "workspace", cwd: root, path: rel, ...extraSuffix };
      }
    }
  }

  // External local path (e.g. sibling repository `../cardpool-docs/tools/mcu/B16.md`).
  const parentDir = posixDirname(cwd);
  if (parentDir && !isDangerousLocalPath(parentDir)) {
    const underParent = relativeToWorkspace(parentDir, absPath);
    if (underParent) {
      const slash = underParent.indexOf("/");
      if (slash > 0) {
        const siblingRoot = joinNormalized(parentDir, underParent.slice(0, slash));
        const relPath = underParent.slice(slash + 1);
        if (
          relPath &&
          !isDangerousLocalPath(siblingRoot) &&
          !relPath.split("/").some((s) => !s || s === ".." || s === ".")
        ) {
          return { kind: "external", cwd: siblingRoot, path: relPath, absPath, ...extraSuffix };
        }
      }
    }
  }

  const rootDir = posixDirname(absPath);
  const fileName = posixBasename(absPath);
  if (!rootDir || !fileName || isDangerousLocalPath(rootDir)) return null;
  return { kind: "external", cwd: rootDir, path: fileName, absPath, ...extraSuffix };
}

// Accept Markdown destinations, not arbitrary protocols or network shares.
// Resolve absolute paths only against the conversation's own workspace.
export function workspaceLocation(raw: string, cwd: string): FileLocation | null {
  const resolved = resolveFileReference(raw, { cwd });
  if (!resolved || resolved.kind !== "workspace") return null;
  return {
    path: resolved.path,
    ...(resolved.line ? { line: resolved.line } : {}),
  };
}

const locationSuffix = /(?:#L(\d+)(?:C\d+)?(?:-L?\d+)?|:(\d+)(?::\d+)?)$/i;
const sourceName = /(?:\.(?:[cm]?[jt]sx?|mdx?|py|rs|go|jsonc?|ya?ml|toml|css|scss|html?|vue|svelte|sh|sql|java|kt|c|cpp|h|hpp|cs|rb|php|xml|txt|log|ini|csv|ipynb|lock|svg|png|jpe?g|gif|webp|ico|avif|bmp|pdf)|^(?:Dockerfile|Makefile|\.gitignore|\.env))$/i;

export function fileLike(value: string, explicit = false): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  const withoutLoc = extractLocationSuffix(trimmed).path;
  if (!withoutLoc || withoutLoc.startsWith("#")) return false;
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(withoutLoc) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(withoutLoc)) return false;
  if (explicit) return /^(?:file:\/\/|\/|[a-z]:[\\/])/i.test(withoutLoc) || /[\\/]/.test(withoutLoc) || /\.[\w-]+$/.test(withoutLoc) || sourceName.test(withoutLoc);
  return !/\s/.test(withoutLoc) && (sourceName.test(withoutLoc) || (/[\\/]/.test(withoutLoc) && /\.[\w-]+$/.test(withoutLoc)));
}

// Convert local references to inert spans *before* URL sanitization. Only the
// React renderer may turn one into an editor action, after checking the root.
function reference(value: string, children: Element["children"]): Element {
  return { type: "element", tagName: "span", properties: { dataAfFile: value }, children };
}

const pathToken = /(^|[\s(（【，：])(@?(?:[a-z]:)?[\p{L}\d_./\\-]+(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?)(?=$|[\s,，。;；)）】])/giu;

export function rehypeFileReferences() {
  return (tree: Root) => {
    function visit(node: RootContent): RootContent[] {
      if (node.type === "text" && /[./\\]/.test(node.value)) {
        const parts: RootContent[] = [];
        let end = 0;
        for (const match of node.value.matchAll(pathToken)) {
          const value = match[2];
          if (!value.startsWith("@") && !/[\\/]/.test(value) && !/^(?:README|CHANGELOG|package)\./i.test(value)) continue;
          if (!fileLike(value)) continue;
          const start = match.index + match[1].length;
          if (start > end) parts.push({ type: "text", value: node.value.slice(end, start) });
          parts.push(reference(value, [{ type: "text", value }]));
          end = start + value.length;
        }
        if (!end) return [node];
        if (end < node.value.length) parts.push({ type: "text", value: node.value.slice(end) });
        return parts;
      }
      if (node.type !== "element" || ["pre", "script", "style", "svg", "math", "kbd"].includes(node.tagName)) return [node];
      if (node.tagName === "a") {
        const href = node.properties.href;
        return typeof href === "string" && fileLike(href, true) ? [reference(href, node.children)] : [node];
      }
      if (node.tagName === "code") {
        const text = node.children[0];
        return node.children.length === 1 && text.type === "text" && fileLike(text.value)
          ? [reference(text.value, [node])] : [node];
      }
      node.children = node.children.flatMap(visit) as Element["children"];
      return [node];
    }
    tree.children = tree.children.flatMap(visit);
  };
}
