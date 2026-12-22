/**
 * Strict whitelist inline SVG sanitizer for GenUI `SvgVisual` elements.
 * - Parses via `DOMParser("image/svg+xml")` and rebuilds a clean XML string.
 * - Drops `<script>`, `<foreignObject>`, `<image>`, `<use>`, `<iframe>`, `<style>`,
 *   `<animate*>`, all `on*` attributes, and any `javascript:` / `data:` / remote URLs.
 * - Rewrites semantic CSS vars (`var(--primary)` / `var(--chart-1)` etc.) into
 *   AutumnFlow's real `hsl(var(--...))` tokens so SVGs adapt seamlessly across all 4 themes.
 * - Namespaces internal `#id` references with `idPrefix` to avoid collisions across cards.
 */

import { GEN_UI_MAX_SVG_BYTES } from "../../../../shared/gen-ui";

export const SVG_VISUAL_MAX_BYTES = GEN_UI_MAX_SVG_BYTES;
export const SVG_VISUAL_MAX_NODES = 800;
export const SVG_VISUAL_DEFAULT_VIEWBOX = "0 0 600 240";

const ALLOWED_SVG_TAG_CANONICAL: Record<string, string> = {
  svg: "svg",
  g: "g",
  path: "path",
  rect: "rect",
  circle: "circle",
  ellipse: "ellipse",
  line: "line",
  polyline: "polyline",
  polygon: "polygon",
  text: "text",
  tspan: "tspan",
  defs: "defs",
  lineargradient: "linearGradient",
  radialgradient: "radialGradient",
  stop: "stop",
  marker: "marker",
  clippath: "clipPath",
  title: "title",
  desc: "desc",
};

const ALLOWED_SVG_ATTR_CANONICAL: Record<string, string> = {
  viewbox: "viewBox",
  width: "width",
  height: "height",
  x: "x",
  y: "y",
  x1: "x1",
  y1: "y1",
  x2: "x2",
  y2: "y2",
  cx: "cx",
  cy: "cy",
  r: "r",
  rx: "rx",
  ry: "ry",
  d: "d",
  points: "points",
  transform: "transform",
  preserveaspectratio: "preserveAspectRatio",
  id: "id",
  "clip-path": "clip-path",
  "marker-start": "marker-start",
  "marker-mid": "marker-mid",
  "marker-end": "marker-end",
  fill: "fill",
  "fill-opacity": "fill-opacity",
  "fill-rule": "fill-rule",
  stroke: "stroke",
  "stroke-width": "stroke-width",
  "stroke-opacity": "stroke-opacity",
  "stroke-linecap": "stroke-linecap",
  "stroke-linejoin": "stroke-linejoin",
  "stroke-dasharray": "stroke-dasharray",
  "stroke-dashoffset": "stroke-dashoffset",
  "stroke-miterlimit": "stroke-miterlimit",
  opacity: "opacity",
  color: "color",
  "vector-effect": "vector-effect",
  "text-anchor": "text-anchor",
  "dominant-baseline": "dominant-baseline",
  "alignment-baseline": "alignment-baseline",
  "baseline-shift": "baseline-shift",
  dx: "dx",
  dy: "dy",
  "font-size": "font-size",
  "font-weight": "font-weight",
  "font-family": "font-family",
  "font-style": "font-style",
  "letter-spacing": "letter-spacing",
  "text-decoration": "text-decoration",
  offset: "offset",
  "stop-color": "stop-color",
  "stop-opacity": "stop-opacity",
  gradientunits: "gradientUnits",
  gradienttransform: "gradientTransform",
  spreadmethod: "spreadMethod",
  fx: "fx",
  fy: "fy",
  fr: "fr",
  refx: "refX",
  refy: "refY",
  markerwidth: "markerWidth",
  markerheight: "markerHeight",
  markerunits: "markerUnits",
  orient: "orient",
  clippathunits: "clipPathUnits",
  role: "role",
  "aria-label": "aria-label",
  "aria-hidden": "aria-hidden",
  focusable: "focusable",
};

const SEMANTIC_VAR_MAP: Record<string, string> = {
  "--foreground": "hsl(var(--foreground))",
  "--fg": "hsl(var(--foreground))",
  "--muted-foreground": "hsl(var(--muted-foreground))",
  "--muted-fg": "hsl(var(--muted-foreground))",
  "--background": "hsl(var(--background))",
  "--bg": "hsl(var(--background))",
  "--card": "hsl(var(--card))",
  "--card-foreground": "hsl(var(--card-foreground))",
  "--muted": "hsl(var(--muted))",
  "--surface": "hsl(var(--muted))",
  "--border": "hsl(var(--border))",
  "--primary": "hsl(var(--primary))",
  "--primary-foreground": "hsl(var(--primary-foreground))",
  "--primary-fg": "hsl(var(--primary-foreground))",
  "--secondary": "hsl(var(--secondary))",
  "--secondary-foreground": "hsl(var(--secondary-foreground))",
  "--accent": "hsl(var(--accent))",
  "--accent-foreground": "hsl(var(--accent-foreground))",
  "--signal": "hsl(var(--signal))",
  "--success": "hsl(var(--success))",
  "--warning": "hsl(var(--warning))",
  "--destructive": "hsl(var(--destructive))",
  "--danger": "hsl(var(--destructive))",
  "--ring": "hsl(var(--ring))",
  "--chart-1": "hsl(var(--primary))",
  "--chart-2": "hsl(var(--success))",
  "--chart-3": "hsl(var(--warning))",
  "--chart-4": "hsl(var(--signal))",
  "--chart-5": "hsl(var(--destructive))",
};

const LOCAL_URL_REF_RE = /^url\(\s*#([a-zA-Z_][\w-]{0,63})\s*\)$/;
const VALID_ID_RE = /^[a-zA-Z_][\w-]{0,63}$/;
const DANGEROUS_VALUE_RE =
  /(?:\b(?:javascript|vbscript|data)\s*:|expression\s*\(|@import|[\u0000-\u0008\u000b\u000c\u000e-\u001f])/i;
const PATH_DATA_RE = /^[MmZzLlHhVvCcSsQqTtAa0-9\s.,+-eE]+$/;
const POINTS_RE = /^[0-9\s.,+-eE]+$/;
const PAINT_ATTRS = new Set(["fill", "stroke", "stop-color", "color"]);
const URL_REF_ATTRS = new Set(["clip-path", "marker-start", "marker-mid", "marker-end"]);
const TEXT_ONLY_TAGS = new Set(["text", "tspan", "title", "desc"]);
const BARE_VAR_RE = /^var\(\s*(--[a-zA-Z0-9-]+)(?:\s*,[^)]+)?\s*\)$/;
const HSL_VAR_RE = /^hsl\(\s*var\(\s*(--[a-zA-Z0-9-]+)\s*\)(?:\s*\/\s*[0-9.]+%?)?\s*\)$/;

export interface SanitizeInlineSvgOptions {
  idPrefix?: string;
}

export type SanitizeInlineSvgResult =
  | { ok: true; svg: string }
  | { ok: false; reason: string };

function escapeXmlText(input: string): string {
  return input.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(input: string): string {
  return escapeXmlText(input).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function parsePositiveNumber(raw: string | null): number | null {
  if (!raw) return null;
  const match = /^\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*$/i.exec(raw);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeViewBox(
  raw: string | null,
  widthAttr: string | null,
  heightAttr: string | null,
): string {
  if (raw) {
    const parts = raw
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      return parts.join(" ");
    }
  }
  const w = parsePositiveNumber(widthAttr) ?? 600;
  const h = parsePositiveNumber(heightAttr) ?? 240;
  return `0 0 ${w} ${h}`;
}

function sanitizePaintValue(raw: string, idPrefix: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || DANGEROUS_VALUE_RE.test(trimmed)) return null;
  if (trimmed === "none" || trimmed === "transparent" || trimmed === "currentColor") {
    return trimmed;
  }
  const urlMatch = LOCAL_URL_REF_RE.exec(trimmed);
  if (urlMatch) {
    return `url(#${idPrefix}${urlMatch[1]})`;
  }
  const hslMatch = HSL_VAR_RE.exec(trimmed);
  if (hslMatch && SEMANTIC_VAR_MAP[hslMatch[1]!]) {
    return trimmed;
  }
  const varMatch = BARE_VAR_RE.exec(trimmed);
  if (varMatch) {
    return SEMANTIC_VAR_MAP[varMatch[1]!] ?? "currentColor";
  }
  // Safe color literals (named, rgb/rgba, hsl/hsla, hex)
  if (
    /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s/+-]+\)|[a-zA-Z]{3,20})$/.test(trimmed)
  ) {
    return trimmed;
  }
  return null;
}

function sanitizeAttribute(
  canonicalName: string,
  rawValue: string,
  idPrefix: string,
): string | null {
  const value = rawValue.trim();
  if (!value || DANGEROUS_VALUE_RE.test(value)) return null;

  if (canonicalName === "id") {
    return VALID_ID_RE.test(value) ? `${idPrefix}${value}` : null;
  }
  if (URL_REF_ATTRS.has(canonicalName)) {
    const m = LOCAL_URL_REF_RE.exec(value);
    return m ? `url(#${idPrefix}${m[1]})` : null;
  }
  if (PAINT_ATTRS.has(canonicalName)) {
    return sanitizePaintValue(value, idPrefix);
  }
  if (canonicalName === "d") {
    return PATH_DATA_RE.test(value) ? value : null;
  }
  if (canonicalName === "points") {
    return POINTS_RE.test(value) ? value : null;
  }
  if (canonicalName === "transform") {
    return /^[a-zA-Z0-9\s.,()+-]+$/.test(value) ? value : null;
  }
  if (canonicalName === "width" || canonicalName === "height") {
    return /^[0-9.]+(?:px|%|em|rem)?$/.test(value) ? value : null;
  }
  if (value.length > 512) return null;
  return value;
}

export function sanitizeInlineSvg(
  rawSvg: string,
  options: SanitizeInlineSvgOptions = {},
): SanitizeInlineSvgResult {
  const trimmed = rawSvg.trim();
  if (!trimmed) return { ok: false, reason: "SVG 内容为空" };
  if (new TextEncoder().encode(trimmed).length > SVG_VISUAL_MAX_BYTES) {
    return { ok: false, reason: `SVG 体积超过 ${Math.round(SVG_VISUAL_MAX_BYTES / 1024)} KiB 上限` };
  }
  if (typeof DOMParser === "undefined") {
    return { ok: false, reason: "当前环境不支持 SVG 解析" };
  }

  const idPrefix = options.idPrefix ? `${options.idPrefix.replace(/[^a-zA-Z0-9_-]/g, "")}_` : "";
  // Recover bare `&` (e.g. "R & D") that aren't valid XML entities so DOMParser doesn't fail needlessly.
  const xmlNormalized = trimmed.replace(
    /&(?!(?:#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);)/g,
    "&amp;",
  );
  const doc = new DOMParser().parseFromString(xmlNormalized, "image/svg+xml");
  const parseError = doc.querySelector("parsererror");
  if (parseError) {
    return { ok: false, reason: "SVG XML 语法解析失败" };
  }

  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") {
    return { ok: false, reason: "根节点必须是 <svg>" };
  }

  let nodeCount = 0;

  const serializeNode = (el: Element, isRoot: boolean): string => {
    nodeCount += 1;
    if (nodeCount > SVG_VISUAL_MAX_NODES) return "";

    const tag = ALLOWED_SVG_TAG_CANONICAL[el.tagName.toLowerCase()];
    if (!tag) return "";

    const attrs: string[] = [];
    if (isRoot) {
      const viewBox = normalizeViewBox(
        el.getAttribute("viewBox") ?? el.getAttribute("viewbox"),
        el.getAttribute("width"),
        el.getAttribute("height"),
      );
      attrs.push('xmlns="http://www.w3.org/2000/svg"');
      attrs.push(`viewBox="${escapeXmlAttr(viewBox)}"`);
      attrs.push('width="100%"');
    }

    for (const attr of Array.from(el.attributes)) {
      const lower = attr.name.toLowerCase();
      if (lower.startsWith("on") || lower === "style" || lower === "href" || lower === "xlink:href") {
        continue;
      }
      if (isRoot && (lower === "viewbox" || lower === "width" || lower === "height" || lower === "xmlns")) {
        continue;
      }
      const canonical = ALLOWED_SVG_ATTR_CANONICAL[lower];
      if (!canonical) continue;
      const clean = sanitizeAttribute(canonical, attr.value, idPrefix);
      if (clean !== null) {
        attrs.push(`${canonical}="${escapeXmlAttr(clean)}"`);
      }
    }

    const childrenParts: string[] = [];
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 1) {
        const piece = serializeNode(child as Element, false);
        if (piece) childrenParts.push(piece);
      } else if (child.nodeType === 3 && TEXT_ONLY_TAGS.has(tag)) {
        const text = child.textContent ?? "";
        if (text) childrenParts.push(escapeXmlText(text));
      }
    }

    const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
    if (childrenParts.length === 0) {
      return `<${tag}${attrStr} />`;
    }
    return `<${tag}${attrStr}>${childrenParts.join("")}</${tag}>`;
  };

  const out = serializeNode(root, true);
  if (!out) return { ok: false, reason: "SVG 中无合法矢量节点" };
  return { ok: true, svg: out };
}
