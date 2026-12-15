import type { Element, Root, RootContent } from "hast";
import { relativeToWorkspace } from "./composer-drop";

export interface FileLocation {
  path: string;
  line?: number;
}

// Accept Markdown destinations, not arbitrary protocols or network shares.
// Resolve absolute paths only against the conversation's own workspace.
export function workspaceLocation(raw: string, cwd: string): FileLocation | null {
  let path = raw.replace(/^@/, "").replace(/\\/g, "/");
  if (/^file:\/\//i.test(path)) {
    if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(path)) return null;
    path = path.replace(/^file:\/\/(?:localhost)?/i, "");
  }
  try {
    path = decodeURIComponent(path).replace(/\\/g, "/");
  } catch {
    return null;
  }
  const suffix = path.match(locationSuffix);
  const line = suffix && Number(suffix[1] ?? suffix[2]);
  if (suffix) path = path.slice(0, -suffix[0].length);
  path = path.replace(/^\/([a-z]:\/)/i, "$1");
  if (!cwd || !path || /[\u0000-\u001f?#]/.test(path) || path.startsWith("//")) return null;
  if (/^(?:[a-z]:)?\//i.test(path)) path = relativeToWorkspace(cwd, path) ?? "";
  path = path.replace(/^\.\//, "");
  if (!path || path.includes(":") || path.split("/").some((s) => !s || s === ".." || s === ".")) return null;
  return { path, ...(line && Number.isSafeInteger(line) ? { line } : {}) };
}

const locationSuffix = /(?:#L(\d+)(?:C\d+)?(?:-L?\d+)?|:(\d+)(?::\d+)?)$/i;
const sourceName = /(?:\.(?:[cm]?[jt]sx?|mdx?|py|rs|go|jsonc?|ya?ml|toml|css|scss|html?|vue|svelte|sh|sql|java|kt|c|cpp|h|hpp|cs|rb|php|xml|txt|log|ini|csv|ipynb|lock)|^(?:Dockerfile|Makefile|\.gitignore|\.env))$/i;

function fileLike(value: string, explicit = false) {
  const path = value.replace(locationSuffix, "");
  if (!path || path.startsWith("#")) return false;
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path) && !/^(?:file:\/\/|[a-z]:[\\/])/i.test(path)) return false;
  if (explicit) return /^(?:file:\/\/|\/|[a-z]:[\\/])/i.test(path) || /[\\/]/.test(path) || /\.[\w-]+$/.test(path) || sourceName.test(path);
  return !/\s/.test(path) && (sourceName.test(path) || (/[\\/]/.test(path) && /\.[\w-]+$/.test(path)));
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
