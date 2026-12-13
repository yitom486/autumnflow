/**
 * Streaming Markdown structural scanner and complex-block pacing utilities.
 *
 * Identifies source `[start, end]` byte/UTF-16 ranges for complex Markdown
 * blocks (fenced code blocks, GFM tables, and display math blocks) so the
 * client-side streaming smoother can advance prose fluidly every frame while
 * releasing complex blocks cleanly on native rAF / dynamic frame budgets
 * without per-character table/fence thrashing or fixed artificial delays.
 */

export interface MarkdownBlockRange {
  readonly start: number;
  readonly end: number;
}

const FENCE_OPEN_RE = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d+[.)])[ \t]+)*(`{3,}|~{3,})([^\n]*)$/;
const TABLE_SEP_RE = /^[ \t]*(?:>[ \t]*)*(?:\|[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?|:?-+:?[ \t]*\|[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?)[ \t]*$/;
const BLOCK_MATH_OPEN_RE = /^[ \t]*(?:>[ \t]*)*(\$\$|\\\[)/;

interface LineSlice {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function splitLineSlices(markdown: string): LineSlice[] {
  const lines: LineSlice[] = [];
  let start = 0;
  for (let i = 0; i < markdown.length; i++) {
    if (markdown.charCodeAt(i) === 10 /* \n */) {
      const textEnd = i > start && markdown.charCodeAt(i - 1) === 13 /* \r */ ? i - 1 : i;
      lines.push({ start, end: i + 1, text: markdown.slice(start, textEnd) });
      start = i + 1;
    }
  }
  if (start < markdown.length) {
    lines.push({ start, end: markdown.length, text: markdown.slice(start) });
  }
  return lines;
}

function isClosingFence(line: string, markerChar: string, markerLen: number): boolean {
  const trimmed = line.replace(/^[ \t]*(?:>[ \t]*)*/, "").trim();
  if (trimmed.length < markerLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

/**
 * Scan `markdown` in a single O(N) pass and return exact non-overlapping source
 * ranges for fenced code blocks, GFM tables, and display math blocks.
 */
export function getComplexMarkdownRanges(markdown: string): MarkdownBlockRange[] {
  if (!markdown) return [];
  const hasCandidate =
    markdown.includes("```") ||
    markdown.includes("~~~") ||
    markdown.includes("|") ||
    markdown.includes("$$") ||
    markdown.includes("\\[");
  if (!hasCandidate) return [];

  const lines = splitLineSlices(markdown);
  const ranges: MarkdownBlockRange[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = line.text.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const markerChar = marker[0];
      const markerLen = marker.length;
      const start = line.start;
      let end = markdown.length;
      let j = i + 1;
      while (j < lines.length) {
        if (isClosingFence(lines[j].text, markerChar, markerLen)) {
          end = lines[j].end;
          j++;
          break;
        }
        j++;
      }
      ranges.push({ start, end });
      i = j;
      continue;
    }

    // 2. Display math block ($$ ... $$ or \[ ... \])
    const mathMatch = line.text.match(BLOCK_MATH_OPEN_RE);
    if (mathMatch) {
      const opener = mathMatch[1];
      const closer = opener === "$$" ? "$$" : "\\]";
      const start = line.start;
      const openerIdx = line.text.indexOf(opener);
      const restOnFirstLine = line.text.slice(openerIdx + opener.length);
      if (restOnFirstLine.includes(closer)) {
        ranges.push({ start, end: line.end });
        i++;
        continue;
      }
      let end = markdown.length;
      let j = i + 1;
      while (j < lines.length) {
        if (lines[j].text.includes(closer)) {
          end = lines[j].end;
          j++;
          break;
        }
        j++;
      }
      ranges.push({ start, end });
      i = j;
      continue;
    }

    // 3. GFM table (header line with `|` + separator line + contiguous table rows)
    if (
      line.text.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1].text)
    ) {
      const start = line.start;
      let end = lines[i + 1].end;
      let j = i + 2;
      while (j < lines.length) {
        const row = lines[j].text;
        if (!row.trim() || !row.includes("|")) break;
        end = lines[j].end;
        j++;
      }
      ranges.push({ start, end });
      i = j;
      continue;
    }

    i++;
  }

  return ranges;
}

/**
 * Pace reveal cursor across complex Markdown blocks:
 * - Advances prose before a complex block cleanly up to its `start` offset.
 * - Once inside a complex block, releases up to `end` as soon as `msSincePaint`
 *   satisfies `minIntervalMs` (default `0`: immediate native rAF release with
 *   no hardcoded delay, adapting dynamically to whatever frame rate the device
 *   achieves).
 */
export function paceComplexMarkdown(
  ranges: readonly MarkdownBlockRange[],
  visibleLength: number,
  nextPosition: number,
  msSincePaint = 0,
  minIntervalMs = 0,
): number {
  for (const { start, end } of ranges) {
    if (end <= visibleLength) continue;
    if (start > nextPosition) break;
    if (start > visibleLength) return start;
    return msSincePaint >= minIntervalMs ? end : visibleLength;
  }
  return nextPosition;
}

/**
 * If `markdown` currently ends inside an UNCLOSED `mermaid` code fence, return
 * the trimmed code body of that trailing fence so `MermaidBlock` can show a
 * calm streaming placeholder instead of failing to parse partial syntax.
 * Completed Mermaid fences return `null` so they render normally even while the
 * rest of the assistant message is still streaming.
 */
export function extractOpenMermaidTail(markdown: string): string | null {
  if (!markdown || !/mermaid/i.test(markdown)) return null;
  const lines = splitLineSlices(markdown);
  let open: { markerChar: string; markerLen: number; isMermaid: boolean; bodyStart: number } | null = null;

  for (const line of lines) {
    if (!open) {
      const m = line.text.match(FENCE_OPEN_RE);
      if (!m) continue;
      const marker = m[1];
      const info = (m[2] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      open = {
        markerChar: marker[0],
        markerLen: marker.length,
        isMermaid: info === "mermaid",
        bodyStart: line.end,
      };
    } else if (isClosingFence(line.text, open.markerChar, open.markerLen)) {
      open = null;
    }
  }

  if (!open || !open.isMermaid) return null;
  return markdown.slice(open.bodyStart).trim();
}
