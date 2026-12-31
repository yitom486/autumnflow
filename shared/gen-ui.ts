/**
 * Universal Declarative Generative UI Contract for AutumnFlow.
 *
 * Design principles (aligned with montree-chat, zero external coupling):
 * 1. Flat `{ root, elements, state?, computed?, sharedScope? }` graph — zero recursive `$ref`,
 *    works reliably across all ACP agents (Codex, Claude, OpenCode, Gemini, etc.).
 * 2. Forgiving normalization — automatically flattens nested JSX-like trees, normalizes
 *    common property aliases & casing, strips prototype-pollution keys, and emits precise
 *    diagnostics only when unrenderable or violating safety caps.
 * 3. Supports incremental patching (`GenUiPatch`) for `patch_gen_ui` live updates.
 */

import {
  GEN_UI_MAX_ACTIONS,
  GEN_UI_MAX_ARRAY_ITEMS,
  GEN_UI_MAX_OBJECT_FIELDS,
  GEN_UI_MAX_TEXT_CHARS,
  GenUiQueryCache,
  buildGenUiActionsPrompt,
  buildGenUiPrompt,
  createGenUiLibrary,
  genUiExample,
  prepareGenUiActions,
  prepareGenUiDataSource,
  repairGenUiSpec,
  selectGenUiDefinitions,
  type GenUiActionHandler,
  type GenUiActionPlan,
  type GenUiActionRequest,
  type GenUiActionResult,
  type GenUiActionStep,
  type GenUiArrayTruncation,
  type GenUiComponentDefinition,
  type GenUiDataSource,
  type GenUiDataSourcePlan,
  type GenUiDefinitions,
  type GenUiLibrary,
  type GenUiLimitOptions,
  type GenUiPromptOptions,
  type GenUiPropsOf,
  type GenUiRepair,
  type GenUiStreamFormat,
  type GenUiTools,
  type GenUiTruncation,
} from "@yitom/genui-core";

export {
  GEN_UI_MAX_ACTIONS,
  GEN_UI_MAX_ARRAY_ITEMS,
  GEN_UI_MAX_OBJECT_FIELDS,
  GEN_UI_MAX_TEXT_CHARS,
  GenUiQueryCache,
  buildGenUiActionsPrompt,
  buildGenUiPrompt,
  createGenUiLibrary,
  genUiExample,
  prepareGenUiActions,
  prepareGenUiDataSource,
  repairGenUiSpec,
  selectGenUiDefinitions,
  type GenUiActionHandler,
  type GenUiActionPlan,
  type GenUiActionRequest,
  type GenUiActionResult,
  type GenUiActionStep,
  type GenUiArrayTruncation,
  type GenUiComponentDefinition,
  type GenUiDataSource,
  type GenUiDataSourcePlan,
  type GenUiDefinitions,
  type GenUiLibrary,
  type GenUiLimitOptions,
  type GenUiPromptOptions,
  type GenUiPropsOf,
  type GenUiRepair,
  type GenUiStreamFormat,
  type GenUiTools,
  type GenUiTruncation,
};

/** Host-registered extension component definitions shared by prompts, validation, and lazy React loaders. */
export const AUTUMNFLOW_GEN_UI_DEFINITIONS = {
  Heatmap: {
    description: "2D numeric matrix heatmap with diverging or sequential color scales",
    props: {
      values: { type: "array", optional: true },
      matrix: { type: "array", optional: true },
      data: { type: "array", optional: true },
      title: { type: "string", optional: true },
      rowLabels: { type: "array", optional: true },
      colLabels: { type: "array", optional: true },
      scale: { type: "string", optional: true },
      caption: { type: "string", optional: true },
      columns: { type: "number", optional: true },
      cols: { type: "number", optional: true },
      showValues: { type: "boolean", optional: true },
      precision: { type: "number", optional: true },
      min: { type: "number", optional: true },
      max: { type: "number", optional: true },
    },
  },
} as const satisfies GenUiDefinitions;

export type AutumnFlowGenUiExtensionName = keyof typeof AUTUMNFLOW_GEN_UI_DEFINITIONS;

export const AUTUMNFLOW_DEFAULT_GEN_UI_EXTENSIONS = [
  "Heatmap",
] as const satisfies readonly AutumnFlowGenUiExtensionName[];

/** Build a pruned `@yitom/genui-core` 0.2.0 library for a chosen subset of host extensions. */
export function createAutumnFlowGenUiLibrary(): ReturnType<
  typeof createGenUiLibrary<
    Pick<
      typeof AUTUMNFLOW_GEN_UI_DEFINITIONS,
      (typeof AUTUMNFLOW_DEFAULT_GEN_UI_EXTENSIONS)[number]
    >
  >
>;
export function createAutumnFlowGenUiLibrary<const K extends AutumnFlowGenUiExtensionName>(
  include: readonly K[],
): ReturnType<typeof createGenUiLibrary<Pick<typeof AUTUMNFLOW_GEN_UI_DEFINITIONS, K>>>;
export function createAutumnFlowGenUiLibrary(
  include: readonly AutumnFlowGenUiExtensionName[] = AUTUMNFLOW_DEFAULT_GEN_UI_EXTENSIONS,
) {
  return createGenUiLibrary(selectGenUiDefinitions(AUTUMNFLOW_GEN_UI_DEFINITIONS, include));
}

/** AutumnFlow's canonical `@yitom/genui-core` 0.2.0 component library (33 built-ins + selected extensions). */
export const AUTUMNFLOW_GEN_UI_LIBRARY = createAutumnFlowGenUiLibrary();

/** Generate a pruned model prompt tailored to the requested intent & AutumnFlow's active extensions. */
export function buildAutumnFlowGenUiPrompt(options: GenUiPromptOptions): string {
  return AUTUMNFLOW_GEN_UI_LIBRARY.promptFor(options);
}

export function repairAndValidateGenUiSpec(spec: GenUiSpec): {
  spec: GenUiSpec;
  repairs: GenUiRepair[];
  issues: GenUiDiagnostic[];
} {
  const repaired = repairGenUiSpec(spec);
  const issues = AUTUMNFLOW_GEN_UI_LIBRARY.validate(repaired.spec);
  return { spec: repaired.spec, repairs: repaired.repairs, issues };
}

export class GenUiArrayLimitError extends Error {
  readonly diagnostic: GenUiArrayTruncation;
  constructor(path: string, originalCount: number) {
    super(`输入 ${originalCount} 项，超过 ${GEN_UI_MAX_ARRAY_ITEMS} 项上限。请先汇总或分页。`);
    this.diagnostic = { code: "ARRAY_TRUNCATED", path, originalCount, retainedCount: 0,
      limit: GEN_UI_MAX_ARRAY_ITEMS, message: this.message };
  }
}

export const GEN_UI_MAX_BYTES = 96 * 1024;
export const GEN_UI_MAX_ELEMENTS = 250;
export const GEN_UI_MAX_DEPTH = 14;
export const GEN_UI_MAX_ID_CHARS = 80;
export const GEN_UI_MAX_CODE_CHARS = 24 * 1024;
export const GEN_UI_MAX_SVG_BYTES = 48 * 1024;
export const GEN_UI_MAX_SUBMIT_BYTES = 8 * 1024;
export const GEN_UI_MAX_COMPUTED = 64;
export const GEN_UI_MAX_EXPR_CHARS = 1200;

export const GEN_UI_BUILTIN_TYPES = [
  "Stack",
  "Grid",
  "Card",
  "Tabs",
  "Accordion",
  "Stepper",
  "Separator",
  "Text",
  "Badge",
  "Callout",
  "Progress",
  "Metric",
  "KeyValue",
  "FlipCard",
  "Math",
  "Compare",
  "Matrix",
  "Table",
  "Chart",
  "Diagram",
  "Timeline",
  "Tree",
  "CodeBlock",
  "Select",
  "Segmented",
  "Switch",
  "Slider",
  "Input",
  "Checklist",
  "Quiz",
  "Button",
  "ActionChips",
  "SvgVisual",
  "Heatmap",
] as const;

export type GenUiBuiltinType = (typeof GEN_UI_BUILTIN_TYPES)[number];

export const GEN_UI_CHROME_MODES = ["card", "minimal", "bare"] as const;
export type GenUiChrome = (typeof GEN_UI_CHROME_MODES)[number];

export const GEN_UI_CHART_TYPES = [
  "bar",
  "stackedBar",
  "horizontalBar",
  "line",
  "area",
  "pie",
  "donut",
] as const;
export type GenUiChartType = (typeof GEN_UI_CHART_TYPES)[number];

export interface GenUiElement {
  type: string;
  props?: Record<string, unknown>;
  children?: string[];
  /** Local 0ms conditional visibility expression evaluated against state + computed. */
  visibleWhen?: string;
}

export interface GenUiSpec {
  root: string;
  elements: Record<string, GenUiElement>;
  /** Initial interactive control state indexed by control id. */
  state?: Record<string, unknown>;
  /** Local 0ms derived expressions recalculated whenever state changes. */
  computed?: Record<string, string>;
  /** Optional shared scope name for 0ms cross-card state sync within the same message. */
  sharedScope?: string;
}

export interface GenUiDiagnostic {
  path: string;
  message: string;
  hint?: string;
}

export type GenUiNormalizeResult =
  | { ok: true; value: GenUiSpec; warnings?: GenUiDiagnostic[] }
  | { ok: false; error: string; diagnostics: GenUiDiagnostic[] };

export interface GenUiPatch {
  title?: string;
  summary?: string | null;
  chrome?: GenUiChrome | null;
  root?: string;
  state?: Record<string, unknown>;
  computed?: Record<string, string | null>;
  upsertElements?: Record<string, unknown>;
  removeElements?: string[];
  submitLabel?: string | null;
}

export interface PresentGenUiSpecEnvelope {
  id: string;
  title: string;
  summary?: string;
  chrome?: GenUiChrome;
  submitLabel?: string;
  spec: GenUiSpec;
}

export const FORBIDDEN_GEN_UI_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const GEN_UI_SHARED_SCOPE_RE = /^[a-zA-Z0-9_.:-]{1,40}$/;

const CANONICAL_TYPE_BY_NORMALIZED = new Map<string, GenUiBuiltinType>(
  GEN_UI_BUILTIN_TYPES.map((t) => [t.toLowerCase(), t]),
);

const TYPE_ALIASES: Record<string, GenUiBuiltinType> = {
  vstack: "Stack",
  hstack: "Stack",
  row: "Stack",
  column: "Stack",
  box: "Card",
  panel: "Card",
  divider: "Separator",
  hr: "Separator",
  heading: "Text",
  paragraph: "Text",
  markdown: "Text",
  kpi: "Metric",
  stat: "Metric",
  kv: "KeyValue",
  key_value: "KeyValue",
  alert: "Callout",
  notice: "Callout",
  flip_card: "FlipCard",
  code_block: "CodeBlock",
  code: "CodeBlock",
  action_chips: "ActionChips",
  chips: "ActionChips",
  svg_visual: "SvgVisual",
  svg: "SvgVisual",
  heatmap: "Heatmap",
  heat_map: "Heatmap",
  matrix_grid: "Heatmap",
  grid_heatmap: "Heatmap",
  toggle: "Switch",
  range: "Slider",
  bar_chart: "Chart",
  donut_chart: "Chart",
  line_chart: "Chart",
  pie_chart: "Chart",
};

export function isPlainGenUiObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function normalizeGenUiChrome(raw: unknown): GenUiChrome | undefined {
  if (raw === "card" || raw === "minimal" || raw === "bare") return raw;
  return undefined;
}

export function normalizeGenUiSharedScope(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_GEN_UI_KEYS.has(trimmed)) return undefined;
  return GEN_UI_SHARED_SCOPE_RE.test(trimmed) ? trimmed : undefined;
}

export function canonicalizeGenUiType(rawType: string): string {
  const trimmed = rawType.trim();
  const compact = trimmed.toLowerCase().replace(/[\s-]+/g, "_");
  if (TYPE_ALIASES[compact]) return TYPE_ALIASES[compact];
  const noSep = compact.replace(/_/g, "");
  return CANONICAL_TYPE_BY_NORMALIZED.get(noSep) ?? trimmed;
}

/** Recursively sanitize plain JSON values, removing prototype-pollution keys and capping depth. */
export function sanitizeGenUiValue(
  value: unknown,
  depth = 0,
  maxTextChars = GEN_UI_MAX_TEXT_CHARS,
  path = "$",
): unknown {
  if (depth > 16) return null;
  if (value === null || value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    return value.length > maxTextChars ? value.slice(0, maxTextChars) : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    if (value.length > GEN_UI_MAX_ARRAY_ITEMS) throw new GenUiArrayLimitError(path, value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = sanitizeGenUiValue(value[i], depth + 1, maxTextChars, path + "[" + i + "]");
      if (item !== undefined) out.push(item);
    }
    return out;
  }
  if (isPlainGenUiObject(value)) {
    return sanitizeGenUiRecord(value, depth + 1, undefined, path);
  }
  return undefined;
}

export function sanitizeGenUiRecord(
  input: Record<string, unknown>,
  depth = 0,
  keyMaxTextChars?: Readonly<Record<string, number>>,
  path = "state",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (depth > 16) return out;
  for (const [key, val] of Object.entries(input)) {
    if (!key || FORBIDDEN_GEN_UI_KEYS.has(key)) continue;
    const limit = depth === 0 ? (keyMaxTextChars?.[key] ?? GEN_UI_MAX_TEXT_CHARS) : GEN_UI_MAX_TEXT_CHARS;
    const clean = sanitizeGenUiValue(val, depth + 1, limit, path + "." + key);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

const ELEMENT_PROP_TEXT_LIMITS: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  // Preserve full SvgVisual markup up to overall spec cap so sanitizer reports exact byte-limit errors
  // instead of silently slicing mid-tag into invalid XML.
  SvgVisual: { svg: GEN_UI_MAX_BYTES, content: GEN_UI_MAX_BYTES },
  CodeBlock: { code: GEN_UI_MAX_CODE_CHARS, content: GEN_UI_MAX_CODE_CHARS },
  Diagram: { code: GEN_UI_MAX_CODE_CHARS, mermaid: GEN_UI_MAX_CODE_CHARS, content: GEN_UI_MAX_CODE_CHARS },
};

function normalizeElementProps(type: string, rawProps: Record<string, unknown>, rawNode: Record<string, unknown>, path: string): Record<string, unknown> {
  const props = sanitizeGenUiRecord(rawProps, 0, ELEMENT_PROP_TEXT_LIMITS[type], path + ".props");
  const rawTypeLower = typeof rawNode.type === "string" ? rawNode.type.trim().toLowerCase() : "";
  if (type === "Stack" && props.direction === undefined) {
    if (rawTypeLower === "hstack" || rawTypeLower === "row") props.direction = "horizontal";
    if (rawTypeLower === "vstack" || rawTypeLower === "column") props.direction = "vertical";
  }
  if (type === "Chart" && props.chartType === undefined && props.type === undefined) {
    if (rawTypeLower === "bar_chart") props.chartType = "bar";
    else if (rawTypeLower === "donut_chart") props.chartType = "donut";
    else if (rawTypeLower === "line_chart") props.chartType = "line";
    else if (rawTypeLower === "pie_chart") props.chartType = "pie";
  }
  return props;
}

const ELEMENT_RESERVED_KEYS = new Set(["id", "type", "props", "children", "visibleWhen", "visible_when"]);

/**
 * Flatten an element (which may contain inline child objects instead of IDs)
 * into the flat `elements` map. Returns the element's assigned ID.
 */
export function flattenGenUiElementIntoMap(
  rawEl: unknown,
  preferredId: string | undefined,
  elements: Record<string, GenUiElement>,
  counter: { next: number },
  diagnostics: GenUiDiagnostic[],
  path: string,
  depth = 0,
  inlineStringChildren = false,
): string | null {
  if (depth > GEN_UI_MAX_DEPTH + 2) {
    diagnostics.push({ path, message: `嵌套层数超过上限 (${GEN_UI_MAX_DEPTH})` });
    return null;
  }
  if (Object.keys(elements).length >= GEN_UI_MAX_ELEMENTS) {
    diagnostics.push({ path, message: `元素数量超过上限 (${GEN_UI_MAX_ELEMENTS})` });
    return null;
  }

  // Allow plain strings as shorthand Text elements inside nested children arrays
  if (typeof rawEl === "string") {
    const id = allocateId(preferredId, elements, counter);
    elements[id] = { type: "Text", props: { content: rawEl.slice(0, GEN_UI_MAX_TEXT_CHARS) } };
    return id;
  }

  if (!isPlainGenUiObject(rawEl)) {
    diagnostics.push({ path, message: "元素必须是对象" });
    return null;
  }

  const rawType = typeof rawEl.type === "string" ? rawEl.type.trim() : "";
  if (!rawType) {
    diagnostics.push({ path: `${path}.type`, message: "元素缺少 type 字段" });
    return null;
  }

  const canonicalType = canonicalizeGenUiType(rawType);
  const rawId =
    typeof preferredId === "string" && preferredId.trim()
      ? preferredId.trim()
      : typeof rawEl.id === "string" && rawEl.id.trim()
        ? rawEl.id.trim()
        : undefined;
  const id = allocateId(rawId, elements, counter);

  // Merge explicit `props` with any flat non-reserved keys (forgiving model output)
  const mergedRawProps: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawEl)) {
    if (ELEMENT_RESERVED_KEYS.has(k) || FORBIDDEN_GEN_UI_KEYS.has(k)) continue;
    mergedRawProps[k] = v;
  }
  if (isPlainGenUiObject(rawEl.props)) {
    Object.assign(mergedRawProps, rawEl.props);
  }

  const props = normalizeElementProps(canonicalType, mergedRawProps, rawEl, path);
  const visibleWhenRaw = rawEl.visibleWhen ?? rawEl.visible_when;
  const visibleWhen =
    typeof visibleWhenRaw === "string" && visibleWhenRaw.trim().length > 0
      ? visibleWhenRaw.trim().slice(0, GEN_UI_MAX_EXPR_CHARS)
      : undefined;

  const childIds: string[] = [];
  if (Array.isArray(rawEl.children)) {
    for (let i = 0; i < rawEl.children.length; i += 1) {
      const child = rawEl.children[i];
      if (typeof child === "string") {
        if (inlineStringChildren) {
          const textId = flattenGenUiElementIntoMap(
            child,
            undefined,
            elements,
            counter,
            diagnostics,
            `${path}.children[${i}]`,
            depth + 1,
            true,
          );
          if (textId) childIds.push(textId);
        } else {
          const cleanId = child.trim();
          if (cleanId && !FORBIDDEN_GEN_UI_KEYS.has(cleanId) && cleanId.length <= GEN_UI_MAX_ID_CHARS) {
            childIds.push(cleanId);
          }
        }
      } else if (isPlainGenUiObject(child)) {
        const nestedId = flattenGenUiElementIntoMap(
          child,
          undefined,
          elements,
          counter,
          diagnostics,
          `${path}.children[${i}]`,
          depth + 1,
          inlineStringChildren,
        );
        if (nestedId) childIds.push(nestedId);
      }
    }
  }

  elements[id] = {
    type: canonicalType,
    ...(Object.keys(props).length > 0 ? { props } : {}),
    ...(childIds.length > 0 ? { children: childIds } : {}),
    ...(visibleWhen ? { visibleWhen } : {}),
  };

  return id;
}

function allocateId(
  preferred: string | undefined,
  elements: Record<string, GenUiElement>,
  counter: { next: number },
): string {
  if (
    preferred &&
    preferred.length <= GEN_UI_MAX_ID_CHARS &&
    !FORBIDDEN_GEN_UI_KEYS.has(preferred) &&
    !Object.prototype.hasOwnProperty.call(elements, preferred)
  ) {
    return preferred;
  }
  let candidate = `el_${counter.next++}`;
  while (Object.prototype.hasOwnProperty.call(elements, candidate)) {
    candidate = `el_${counter.next++}`;
  }
  return candidate;
}

function normalizeComputedMap(
  raw: unknown,
  warnings: GenUiDiagnostic[],
): Record<string, string> | undefined {
  if (!isPlainGenUiObject(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || FORBIDDEN_GEN_UI_KEYS.has(k) || k.length > GEN_UI_MAX_ID_CHARS) continue;
    if (typeof v !== "string" || !v.trim()) continue;
    if (count >= GEN_UI_MAX_COMPUTED) {
      warnings.push({
        path: `computed.${k}`,
        message: `computed 表达式超过上限 (${GEN_UI_MAX_COMPUTED})，多余项已忽略`,
      });
      break;
    }
    out[k] = v.trim().slice(0, GEN_UI_MAX_EXPR_CHARS);
    count += 1;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function validateTreeAcyclicAndDepth(
  root: string,
  elements: Record<string, GenUiElement>,
  diagnostics: GenUiDiagnostic[],
): boolean {
  const visiting = new Set<string>();
  let ok = true;

  const walk = (id: string, depth: number, path: string): void => {
    if (depth > GEN_UI_MAX_DEPTH) {
      diagnostics.push({
        path,
        message: `元素嵌套深度超过上限 (${GEN_UI_MAX_DEPTH})`,
        hint: "请减少嵌套层级或拆分为扁平卡片。",
      });
      ok = false;
      return;
    }
    if (visiting.has(id)) {
      diagnostics.push({
        path,
        message: `检测到循环引用: ${id}`,
        hint: "elements.children 必须构成有向无环树。",
      });
      ok = false;
      return;
    }
    const el = elements[id];
    if (!el || !el.children || el.children.length === 0) return;

    visiting.add(id);
    for (const childId of el.children) {
      if (Object.prototype.hasOwnProperty.call(elements, childId)) {
        walk(childId, depth + 1, `${path}.${childId}`);
      }
    }
    visiting.delete(id);
  };

  walk(root, 0, root);
  return ok;
}

/**
 * Forgivingly normalize a raw GenUI spec (flat `{ root, elements }` or nested tree)
 * into a safe, bounded `GenUiSpec`.
 */
export function normalizeGenUiSpec(raw: unknown): GenUiNormalizeResult {
  try {
    return normalizeDocument(raw);
  } catch (error) {
    if (!(error instanceof GenUiArrayLimitError)) throw error;
    return { ok: false, error: error.message, diagnostics: [error.diagnostic] };
  }
}

function normalizeDocument(raw: unknown): GenUiNormalizeResult {
  const diagnostics: GenUiDiagnostic[] = [];
  const warnings: GenUiDiagnostic[] = [];

  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return {
        ok: false,
        error: "GenUI spec 数组为空",
        diagnostics: [{ path: "$", message: "期望至少包含 1 个组件节点" }],
      };
    }
    return normalizeGenUiSpec({ elements: raw });
  }

  if (!isPlainGenUiObject(raw)) {
    return {
      ok: false,
      error: "GenUI spec 必须是 JSON 对象或组件数组",
      diagnostics: [
        {
          path: "$",
          message: "期望对象 { root, elements }、单个组件 { type, ... } 或组件数组 [...]",
          hint: "可直接传入单个组件对象、组件数组，或包含 root 和 elements 的对象",
        },
      ],
    };
  }

  let serializedBytes = 0;
  try {
    serializedBytes = utf8Bytes(JSON.stringify(raw));
  } catch {
    return {
      ok: false,
      error: "GenUI spec 无法序列化为 JSON",
      diagnostics: [{ path: "$", message: "包含不可序列化的值" }],
    };
  }
  if (serializedBytes > GEN_UI_MAX_BYTES) {
    return {
      ok: false,
      error: `GenUI spec 体积超过上限 (${Math.round(GEN_UI_MAX_BYTES / 1024)} KiB)`,
      diagnostics: [
        {
          path: "$",
          message: `当前约 ${Math.round(serializedBytes / 1024)} KiB`,
          hint: "请精简数据行数或拆分为更紧凑的摘要视图。",
        },
      ],
    };
  }

  // Unwrap `{ spec: { ... } }` or `{ spec: [...] }` if caller passed outer envelope directly
  if (Array.isArray(raw.spec)) {
    if (raw.spec.length === 0) {
      return {
        ok: false,
        error: "GenUI spec 数组为空",
        diagnostics: [{ path: "spec", message: "期望至少包含 1 个组件节点" }],
      };
    }
    return normalizeGenUiSpec({
      elements: raw.spec,
      state: raw.state ?? raw.initialState,
      computed: raw.computed,
      sharedScope: raw.sharedScope ?? raw.shared_scope,
    });
  }
  const source = isPlainGenUiObject(raw.spec) ? raw.spec : raw;
  const elements: Record<string, GenUiElement> = {};
  const counter = { next: 1 };
  let rootId: string | null = null;

  const rawElements = source.elements ?? source.components ?? source.nodes;
  if (isPlainGenUiObject(rawElements)) {
    for (const [id, rawEl] of Object.entries(rawElements)) {
      if (!id || FORBIDDEN_GEN_UI_KEYS.has(id) || id.length > GEN_UI_MAX_ID_CHARS) continue;
      flattenGenUiElementIntoMap(rawEl, id, elements, counter, diagnostics, `elements.${id}`, 0);
    }
    const declaredRoot = typeof source.root === "string" ? source.root.trim() : "";
    if (declaredRoot && Object.prototype.hasOwnProperty.call(elements, declaredRoot)) {
      rootId = declaredRoot;
    } else if (Object.keys(elements).length > 0) {
      rootId = Object.keys(elements)[0]!;
      if (declaredRoot) {
        warnings.push({
          path: "root",
          message: `指定的 root "${declaredRoot}" 不存在，已自动回退为 "${rootId}"`,
        });
      }
    }
  } else if (typeof source.type === "string" && source.type.trim()) {
    // Shorthand nested tree directly at root (string children are shorthand Text nodes)
    rootId = flattenGenUiElementIntoMap(source, "root", elements, counter, diagnostics, "$", 0, true);
  } else if (Array.isArray(rawElements) && rawElements.length > 0) {
    // Array of elements -> wrap into a root Stack
    const childIds: string[] = [];
    for (let i = 0; i < rawElements.length; i += 1) {
      const id = flattenGenUiElementIntoMap(
        rawElements[i],
        undefined,
        elements,
        counter,
        diagnostics,
        `elements[${i}]`,
        1,
      );
      if (id) childIds.push(id);
    }
    if (childIds.length > 0) {
      rootId = allocateId("root", elements, counter);
      elements[rootId] = { type: "Stack", props: { gap: "md" }, children: childIds };
    }
  }

  if (!rootId || Object.keys(elements).length === 0) {
    return {
      ok: false,
      error: "GenUI spec 缺少可渲染元素",
      diagnostics:
        diagnostics.length > 0
          ? diagnostics
          : [
              {
                path: "elements",
                message: "elements 为空或不包含合法组件节点",
                hint: "请提供 { root: \"r\", elements: { r: { type: \"Stack\", children: [...] } } }",
              },
            ],
    };
  }

  if (Object.keys(elements).length > GEN_UI_MAX_ELEMENTS) {
    return {
      ok: false,
      error: `GenUI 元素数量超过上限 (${GEN_UI_MAX_ELEMENTS})`,
      diagnostics: [{ path: "elements", message: `共 ${Object.keys(elements).length} 个元素` }],
    };
  }

  if (!validateTreeAcyclicAndDepth(rootId, elements, diagnostics)) {
    return {
      ok: false,
      error: diagnostics[0]?.message ?? "GenUI 树结构校验失败",
      diagnostics,
    };
  }

  for (const [elId, el] of Object.entries(elements)) {
    if (el.type !== "SvgVisual" || !el.props) continue;
    const svgRaw =
      typeof el.props.svg === "string"
        ? el.props.svg
        : typeof el.props.content === "string"
          ? el.props.content
          : "";
    if (svgRaw && utf8Bytes(svgRaw.trim()) > GEN_UI_MAX_SVG_BYTES) {
      warnings.push({
        path: `elements.${elId}.props.svg`,
        message: `SvgVisual 体积超过 ${Math.round(GEN_UI_MAX_SVG_BYTES / 1024)} KiB 上限，前端将拦截渲染`,
        hint: "请精简 SVG 节点数量或合并重复属性。",
      });
    }
  }

  const rawState = source.state ?? source.initialState ?? raw.state ?? raw.initialState;
  const state = isPlainGenUiObject(rawState) ? sanitizeGenUiRecord(rawState) : undefined;
  const computed = normalizeComputedMap(source.computed ?? raw.computed, warnings);
  const sharedScope = normalizeGenUiSharedScope(
    source.sharedScope ?? source.shared_scope ?? raw.sharedScope ?? raw.shared_scope,
  );

  const spec: GenUiSpec = {
    root: rootId,
    elements,
    ...(state && Object.keys(state).length > 0 ? { state } : {}),
    ...(computed ? { computed } : {}),
    ...(sharedScope ? { sharedScope } : {}),
  };

  return {
    ok: true,
    value: spec,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Apply an incremental `GenUiPatch` onto an existing `PresentGenUiSpecEnvelope`. */
export function applyGenUiPatch(
  base: PresentGenUiSpecEnvelope,
  patch: GenUiPatch,
): { ok: true; value: PresentGenUiSpecEnvelope } | { ok: false; error: string; diagnostics: GenUiDiagnostic[] } {
  const nextElements: Record<string, unknown> = { ...base.spec.elements };
  if (Array.isArray(patch.removeElements)) {
    for (const id of patch.removeElements) {
      if (typeof id === "string" && Object.prototype.hasOwnProperty.call(nextElements, id)) {
        delete nextElements[id];
      }
    }
  }
  if (isPlainGenUiObject(patch.upsertElements)) {
    for (const [id, el] of Object.entries(patch.upsertElements)) {
      if (!id || FORBIDDEN_GEN_UI_KEYS.has(id)) continue;
      nextElements[id] = el;
    }
  }

  const nextState: Record<string, unknown> = { ...(base.spec.state ?? {}) };
  if (isPlainGenUiObject(patch.state)) {
    for (const [k, v] of Object.entries(patch.state)) {
      if (!k || FORBIDDEN_GEN_UI_KEYS.has(k)) continue;
      if (v === undefined) delete nextState[k];
      else nextState[k] = v;
    }
  }

  const nextComputed: Record<string, string> = { ...(base.spec.computed ?? {}) };
  if (isPlainGenUiObject(patch.computed)) {
    for (const [k, v] of Object.entries(patch.computed)) {
      if (!k || FORBIDDEN_GEN_UI_KEYS.has(k)) continue;
      if (v === null) delete nextComputed[k];
      else if (typeof v === "string" && v.trim()) nextComputed[k] = v.trim();
    }
  }

  const normalized = normalizeGenUiSpec({
    root: typeof patch.root === "string" && patch.root.trim() ? patch.root.trim() : base.spec.root,
    elements: nextElements,
    state: nextState,
    computed: nextComputed,
    sharedScope: base.spec.sharedScope,
  });

  if (!normalized.ok) return normalized;

  const nextTitle =
    typeof patch.title === "string" && patch.title.trim() ? patch.title.trim() : base.title;
  const nextSummary =
    patch.summary === null
      ? undefined
      : typeof patch.summary === "string"
        ? patch.summary.trim() || undefined
        : base.summary;
  const nextChrome =
    patch.chrome === null
      ? undefined
      : patch.chrome !== undefined
        ? normalizeGenUiChrome(patch.chrome)
        : base.chrome;
  const nextSubmitLabel =
    patch.submitLabel === null
      ? undefined
      : typeof patch.submitLabel === "string"
        ? patch.submitLabel.trim() || undefined
        : base.submitLabel;

  return {
    ok: true,
    value: {
      id: base.id,
      title: nextTitle,
      summary: nextSummary,
      chrome: nextChrome,
      submitLabel: nextSubmitLabel,
      spec: normalized.value,
    },
  };
}
