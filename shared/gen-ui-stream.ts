/**
 * Streaming inline parser for fenced ```gen-ui blocks.
 *
 * Accepts BOTH:
 * 1. Progressive JSONL lines (`{"title":...,"root":"r"}`, `{"id":"r","type":"Stack",...}`)
 *    so the card renders live while the assistant is still streaming.
 * 2. A single complete JSON object (`{"title":...,"spec":{...}}` or `{"root":...,"elements":{...}}`),
 *    with automatic escaping of unescaped literal newlines/tabs inside JSON strings so
 *    multi-line `SvgVisual` or `CodeBlock` values never break JSON parsing.
 */
export {
  createGenUiStreamParser,
  toInlinePresentGenUi,
  type GenUiStreamParser,
} from "@yitom/genui-core";
import {
  FORBIDDEN_GEN_UI_KEYS,
  GenUiArrayLimitError,
  GEN_UI_MAX_EXPR_CHARS,
  GEN_UI_MAX_ID_CHARS,
  flattenGenUiElementIntoMap,
  isPlainGenUiObject,
  normalizeGenUiChrome,
  normalizeGenUiSharedScope,
  normalizeGenUiSpec,
  sanitizeGenUiRecord,
  type GenUiChrome,
  type GenUiDiagnostic,
  type GenUiElement,
  type GenUiSpec,
} from "./gen-ui";

export const GEN_UI_DEFAULT_INLINE_TITLE = "交互视图";

export interface GenUiStreamResult {
  spec: GenUiSpec | null;
  title: string;
  summary?: string;
  chrome?: GenUiChrome;
  submitLabel?: string;
  elementCount: number;
  appliedLines: number;
  diagnostics: GenUiDiagnostic[];
  failed: boolean;
}

export interface ParseGenUiStreamOptions {
  closed?: boolean;
  defaultTitle?: string;
}

/**
 * Escape raw `\n`, `\r`, `\t` inside JSON string literals so models writing multi-line
 * SVG or code snippets inside JSON don't trigger syntax errors.
 */
function escapeControlCharsInJsonStrings(text: string): string {
  let inString = false;
  let escaped = false;
  let changed = false;
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        out += ch;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      if (ch === "\n") {
        changed = true;
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        changed = true;
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        changed = true;
        out += "\\t";
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return changed ? out : text;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainGenUiObject(parsed) ? parsed : null;
  } catch {
    const fixed = escapeControlCharsInJsonStrings(trimmed);
    if (fixed === trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(fixed);
      return isPlainGenUiObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

function tryParseJsonArray(raw: string): unknown[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    const fixed = escapeControlCharsInJsonStrings(trimmed);
    if (fixed === trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(fixed);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

/** Extract top-level balanced `{ ... }` objects from a potentially multi-line JSONL stream. */
function extractJsonObjects(raw: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  const text = raw;
  const n = text.length;
  let i = 0;

  while (i < n) {
    while (i < n && text[i] !== "{") i += 1;
    if (i >= n) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;

    for (let j = i; j < n; j += 1) {
      const ch = text[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          endIdx = j;
          break;
        }
      }
    }

    if (endIdx < 0) break; // Incomplete trailing object while streaming
    const slice = text.slice(i, endIdx + 1);
    const parsed = tryParseJsonObject(slice);
    if (parsed) objects.push(parsed);
    i = endIdx + 1;
  }

  return objects;
}

export function parseGenUiStream(
  raw: string,
  options: ParseGenUiStreamOptions = {},
): GenUiStreamResult {
  try {
    return parseDocument(raw, options);
  } catch (error) {
    if (!(error instanceof GenUiArrayLimitError)) throw error;
    return {
      spec: null, title: options.defaultTitle ?? GEN_UI_DEFAULT_INLINE_TITLE, elementCount: 0,
      appliedLines: 0, diagnostics: [error.diagnostic], failed: options.closed ?? true,
    };
  }
}

function parseDocument(raw: string, options: ParseGenUiStreamOptions): GenUiStreamResult {
  const closed = options.closed ?? true;
  const defaultTitle = options.defaultTitle ?? GEN_UI_DEFAULT_INLINE_TITLE;
  const trimmed = raw.trim();

  if (!trimmed) {
    return {
      spec: null,
      title: defaultTitle,
      elementCount: 0,
      appliedLines: 0,
      diagnostics: [],
      failed: closed,
    };
  }

  // Fast path: top-level JSON array of components `[ { type: ... }, ... ]`
  const wholeArray = tryParseJsonArray(trimmed);
  if (wholeArray) {
    const norm = normalizeGenUiSpec(wholeArray);
    if (norm.ok) {
      return {
        spec: norm.value,
        title: defaultTitle,
        elementCount: Object.keys(norm.value.elements).length,
        appliedLines: 1,
        diagnostics: norm.warnings ?? [],
        failed: false,
      };
    }
    return {
      spec: null,
      title: defaultTitle,
      elementCount: 0,
      appliedLines: 0,
      diagnostics: norm.diagnostics,
      failed: closed,
    };
  }

  // Fast path: single complete JSON spec/envelope
  const whole = tryParseJsonObject(trimmed);
  if (whole && (whole.spec !== undefined || whole.elements !== undefined || whole.type !== undefined)) {
    const norm = normalizeGenUiSpec(whole);
    const title =
      typeof whole.title === "string" && whole.title.trim()
        ? whole.title.trim().slice(0, 160)
        : defaultTitle;
    const summary =
      typeof whole.summary === "string" && whole.summary.trim()
        ? whole.summary.trim()
        : typeof whole.description === "string" && whole.description.trim()
          ? whole.description.trim()
          : undefined;
    const chrome = normalizeGenUiChrome(whole.chrome);
    const submitLabel =
      typeof whole.submitLabel === "string" && whole.submitLabel.trim()
        ? whole.submitLabel.trim().slice(0, 60)
        : undefined;

    if (norm.ok) {
      return {
        spec: norm.value,
        title,
        summary,
        chrome,
        submitLabel,
        elementCount: Object.keys(norm.value.elements).length,
        appliedLines: 1,
        diagnostics: norm.warnings ?? [],
        failed: false,
      };
    }
    return {
      spec: null,
      title,
      summary,
      chrome,
      submitLabel,
      elementCount: 0,
      appliedLines: 0,
      diagnostics: norm.diagnostics,
      failed: closed,
    };
  }

  // Progressive JSONL stream path
  const objects = extractJsonObjects(trimmed);
  let title = defaultTitle;
  let summary: string | undefined;
  let chrome: GenUiChrome | undefined;
  let submitLabel: string | undefined;
  let rootId: string | undefined;
  let explicitRootDeclared = false;
  let sharedScope: string | undefined;
  const elements: Record<string, GenUiElement> = {};
  const topLevelStreamIds: string[] = [];
  const state: Record<string, unknown> = {};
  const computed: Record<string, string> = {};
  const diagnostics: GenUiDiagnostic[] = [];
  const counter = { next: 1 };
  let appliedLines = 0;

  for (let idx = 0; idx < objects.length; idx += 1) {
    const obj = objects[idx]!;
    appliedLines += 1;

    if (typeof obj.title === "string" && obj.title.trim()) {
      title = obj.title.trim().slice(0, 160);
    }
    if (typeof obj.summary === "string" && obj.summary.trim()) {
      summary = obj.summary.trim();
    } else if (typeof obj.description === "string" && obj.description.trim()) {
      summary = obj.description.trim();
    }
    const maybeChrome = normalizeGenUiChrome(obj.chrome);
    if (maybeChrome) chrome = maybeChrome;
    if (typeof obj.submitLabel === "string" && obj.submitLabel.trim()) {
      submitLabel = obj.submitLabel.trim().slice(0, 60);
    }
    if (typeof obj.root === "string" && obj.root.trim() && obj.root.length <= GEN_UI_MAX_ID_CHARS) {
      rootId = obj.root.trim();
      explicitRootDeclared = true;
    }
    const maybeScope = normalizeGenUiSharedScope(obj.sharedScope ?? obj.shared_scope);
    if (maybeScope) sharedScope = maybeScope;

    if (isPlainGenUiObject(obj.state)) {
      Object.assign(state, sanitizeGenUiRecord(obj.state));
    }
    if (isPlainGenUiObject(obj.computed)) {
      for (const [k, v] of Object.entries(obj.computed)) {
        if (!k || FORBIDDEN_GEN_UI_KEYS.has(k)) continue;
        if (typeof v === "string" && v.trim()) {
          computed[k] = v.trim().slice(0, GEN_UI_MAX_EXPR_CHARS);
        }
      }
    }

    if (isPlainGenUiObject(obj.elements)) {
      for (const [elId, rawEl] of Object.entries(obj.elements)) {
        if (!elId || FORBIDDEN_GEN_UI_KEYS.has(elId)) continue;
        flattenGenUiElementIntoMap(rawEl, elId, elements, counter, diagnostics, `line[${idx}].${elId}`, 0);
      }
    } else if (typeof obj.type === "string" && obj.type.trim()) {
      const assigned = flattenGenUiElementIntoMap(
        obj,
        typeof obj.id === "string" ? obj.id : undefined,
        elements,
        counter,
        diagnostics,
        `line[${idx}]`,
        0,
      );
      if (assigned) {
        topLevelStreamIds.push(assigned);
        if (!rootId) rootId = assigned;
      }
    }
  }

  const elementCount = Object.keys(elements).length;
  if (elementCount === 0) {
    return {
      spec: null,
      title,
      summary,
      chrome,
      submitLabel,
      elementCount: 0,
      appliedLines,
      diagnostics,
      failed: closed,
    };
  }

  // When a model streams multiple standalone top-level elements without an explicit
  // `root` container (e.g. a Metric row followed by a Chart), auto-wrap the unreferenced
  // top-level elements in a Stack so none are silently dropped.
  if (!explicitRootDeclared && topLevelStreamIds.length > 1) {
    const referenced = new Set<string>();
    for (const el of Object.values(elements)) {
      if (Array.isArray(el.children)) {
        for (const cid of el.children) referenced.add(cid);
      }
    }
    const orphanRoots = topLevelStreamIds.filter((id) => !referenced.has(id));
    if (orphanRoots.length > 1) {
      let autoRoot = "__stream_root";
      while (Object.prototype.hasOwnProperty.call(elements, autoRoot)) {
        autoRoot = `__stream_root_${counter.next++}`;
      }
      elements[autoRoot] = { type: "Stack", props: { gap: "md" }, children: orphanRoots };
      rootId = autoRoot;
    } else if (orphanRoots.length === 1) {
      rootId = orphanRoots[0]!;
    }
  }

  const effectiveRoot =
    rootId && Object.prototype.hasOwnProperty.call(elements, rootId)
      ? rootId
      : Object.keys(elements)[0]!;

  const normalized = normalizeGenUiSpec({
    root: effectiveRoot,
    elements,
    state,
    computed,
    sharedScope,
  });

  if (!normalized.ok) {
    return {
      spec: null,
      title,
      summary,
      chrome,
      submitLabel,
      elementCount,
      appliedLines,
      diagnostics: [...diagnostics, ...normalized.diagnostics],
      failed: closed,
    };
  }

  return {
    spec: normalized.value,
    title,
    summary,
    chrome,
    submitLabel,
    elementCount: Object.keys(normalized.value.elements).length,
    appliedLines,
    diagnostics: [...diagnostics, ...(normalized.warnings ?? [])],
    failed: false,
  };
}
