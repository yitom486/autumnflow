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

function findLineRewindOffset(text: string, minOffset: number): number {
  const len = text.length;
  if (len <= minOffset) return minOffset;
  const endsWithNewline = text.charCodeAt(len - 1) === 10 /* \n */;
  // If `text` ends with `\n`, rewind 1 line (potential GFM table header awaiting separator).
  // If `text` ends mid-line, rewind 2 lines (current partial line + potential header above it).
  const nl1 = text.lastIndexOf("\n", endsWithNewline ? len - 2 : len - 1);
  if (endsWithNewline) {
    return Math.max(minOffset, nl1 + 1);
  }
  if (nl1 <= minOffset) return minOffset;
  const nl2 = text.lastIndexOf("\n", nl1 - 1);
  return Math.max(minOffset, nl2 + 1);
}

/**
 * Incremental complex-block scanner for streaming prose:
 * - Preserves already-closed complex blocks from the immutable prefix so
 *   high-frequency streaming deltas only scan the newly appended tail (O(delta))
 *   instead of re-splitting and re-scanning the entire message on every chunk.
 * - Falls back transparently to a full scan whenever `nextText` does not extend
 *   `prevText` (e.g., retry rollback or turn-end rewrite).
 */
export function createIncrementalComplexMarkdownScanner(): (
  markdown: string,
) => MarkdownBlockRange[] {
  let prevText = "";
  let prevRanges: MarkdownBlockRange[] = [];

  return (markdown: string): MarkdownBlockRange[] => {
    if (!markdown) {
      prevText = "";
      prevRanges = [];
      return prevRanges;
    }
    if (markdown === prevText) {
      return prevRanges;
    }

    if (prevText.length > 0 && markdown.startsWith(prevText)) {
      const prevLen = prevText.length;
      const last = prevRanges.length > 0 ? prevRanges[prevRanges.length - 1] : undefined;
      let prefix: MarkdownBlockRange[];
      let resumeOffset: number;

      if (last && last.end === prevLen) {
        // The trailing range touched EOF (unclosed fence/math or trailing GFM table);
        // re-scan from its start while keeping all earlier immutable ranges intact.
        prefix = prevRanges.slice(0, -1);
        resumeOffset = last.start;
      } else {
        prefix = prevRanges;
        const minOffset = last ? last.end : 0;
        resumeOffset = findLineRewindOffset(prevText, minOffset);
      }

      const tailRanges = getComplexMarkdownRanges(markdown.slice(resumeOffset));
      if (tailRanges.length === 0) {
        prevText = markdown;
        prevRanges = prefix;
        return prevRanges;
      }

      const merged = prefix.slice();
      for (const range of tailRanges) {
        merged.push({
          start: range.start + resumeOffset,
          end: range.end + resumeOffset,
        });
      }
      prevText = markdown;
      prevRanges = merged;
      return prevRanges;
    }

    prevText = markdown;
    prevRanges = getComplexMarkdownRanges(markdown);
    return prevRanges;
  };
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
  if (
    !markdown ||
    (!markdown.includes("```") && !markdown.includes("~~~")) ||
    !/mermaid/i.test(markdown)
  ) {
    return null;
  }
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

interface OpenFenceState {
  readonly markerChar: string;
  readonly markerLen: number;
  readonly isMermaid: boolean;
  readonly bodyStart: number;
}

/**
 * Incremental O(delta) version of `extractOpenMermaidTail` for 60–120fps
 * streaming frames: commits completed lines so messages with earlier completed
 * Mermaid diagrams never re-split and re-scan the entire message on every chunk.
 */
export function createIncrementalOpenMermaidTail(): (markdown: string) => string | null {
  let prevText = "";
  let prevResult: string | null = null;
  let scannedThrough = 0;
  let openAtScanned: OpenFenceState | null = null;

  const advanceRange = (
    markdown: string,
    from: number,
    to: number,
    initialOpen: OpenFenceState | null,
  ): OpenFenceState | null => {
    let open = initialOpen;
    let lineStart = from;
    while (lineStart < to) {
      const nl = markdown.indexOf("\n", lineStart);
      const lineEnd = nl === -1 || nl >= to ? to : nl + 1;
      const textEnd =
        nl !== -1 && nl < to
          ? nl > lineStart && markdown.charCodeAt(nl - 1) === 13
            ? nl - 1
            : nl
          : to;
      const lineText = markdown.slice(lineStart, textEnd);
      if (!open) {
        const m = lineText.match(FENCE_OPEN_RE);
        if (m) {
          const marker = m[1];
          const info = (m[2] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
          open = {
            markerChar: marker[0],
            markerLen: marker.length,
            isMermaid: info === "mermaid",
            bodyStart: lineEnd,
          };
        }
      } else if (isClosingFence(lineText, open.markerChar, open.markerLen)) {
        open = null;
      }
      lineStart = lineEnd;
    }
    return open;
  };

  return (markdown: string): string | null => {
    if (!markdown) {
      prevText = "";
      prevResult = null;
      scannedThrough = 0;
      openAtScanned = null;
      return null;
    }
    if (markdown === prevText) return prevResult;

    if (!markdown.startsWith(prevText)) {
      scannedThrough = 0;
      openAtScanned = null;
    }

    // Commit only complete lines ending in `\n` so partial trailing fence lines
    // (e.g. ```` `` ```` becoming ```` ``` ```` on the next char) are re-checked cleanly.
    const lastNewline = markdown.lastIndexOf("\n");
    const completeEnd = lastNewline >= scannedThrough ? lastNewline + 1 : scannedThrough;
    if (completeEnd > scannedThrough) {
      openAtScanned = advanceRange(markdown, scannedThrough, completeEnd, openAtScanned);
      scannedThrough = completeEnd;
    }

    const finalOpen =
      markdown.length > scannedThrough
        ? advanceRange(markdown, scannedThrough, markdown.length, openAtScanned)
        : openAtScanned;

    prevText = markdown;
    prevResult = finalOpen && finalOpen.isMermaid ? markdown.slice(finalOpen.bodyStart).trim() : null;
    return prevResult;
  };
}
