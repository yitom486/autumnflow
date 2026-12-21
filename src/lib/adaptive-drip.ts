/**
 * Causal Adaptive Drip engine for streaming assistant text & reasoning.
 *
 * Adapted from OpenCode's Rust `line_reveal/{drip.rs, snap.rs}` architecture
 * and calibrated in visual-weight units (CJK = 2.5, ASCII = 1.0) for UTF-16
 * JavaScript so BOTH Chinese/Japanese/Korean and English prose glide with a
 * silky ~80–180 ms shock-absorber cushion instead of popping raw chunks in 1–2 frames.
 *
 * Core properties:
 * 1. Visual-weight leaky-bucket rate control:
 *    - Estimates arrival velocity (`arrWeightRate`, visual units/s) and batch
 *      cadence (`emaBatchDtSec`) from real server delta bursts.
 *    - Holds an adaptive safety cushion (`cDes = arrWeightRate * clamp(emaBatchDt * 1.15, 0.08..0.22)`)
 *      so bursty 30–120 ms transport batches smooth into steady, jerk-free flow.
 *    - Asymmetric second-order velocity smoothing (`85ms` accel / `180ms` decel).
 * 2. Markdown-safe & word-boundary snapping:
 *    - Never splits UTF-16 surrogate pairs (emoji / supplementary CJK).
 *    - Snaps normal Latin words (<= 16 chars) cleanly to word boundaries while
 *      allowing CJK ideographs and long unbroken tokens (URLs/hashes) to flow fluidly.
 *    - Strips dangling bare Markdown block prefixes (`#`, `###`, `-`, `1.`, `` ``` ``,
 *      `| --- |`) so headings, lists, and code fences never flash half-empty boxes.
 *    - Holds incomplete trailing GFM table rows (`| ...` without `\n`) until either
 *      the newline arrives or `DRIP_TABLE_HOLD_MAX_MS` (180 ms) quiet timeout elapses.
 * 3. Strictly causal, monotonic, zero-replay, and idle-silent:
 *    - Initializes at `initialText.length` on mount (switching back to a live session
 *      never replays already-visible text).
 *    - Snaps immediately on snapshot jumps (>= 800 chars), contractions, or `!live`.
 *    - Disarms completely (`nextWakeMs === null`, 0% CPU) once caught up.
 */

export const DRIP_DRAIN_MS = 90;
export const DRIP_STALL_SNAP_MS = 250;
export const DRIP_TABLE_HOLD_MAX_MS = 180;
export const DRIP_MAX_STREAM_DT_MS = 140;
export const DRIP_MAX_BOUNDARY_WAIT_MS = 120;
export const DRIP_TABLE_LONG_ROW_CHARS = 280;
export const DRIP_INITIAL_SEED_MAX_CHARS = 256;
export const DRIP_FRAME_STEP_MS = 1000 / 60;
export const DRIP_COALESCE_INTERVAL_MS = 1000 / 30;
export const DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS = 800;

const WAKE_MARGIN_MS = 1.5;
const WORD_SNAP_LIMIT = 16;
/** Visual weight of a CJK / fullwidth character relative to ASCII (mirrors UTF-8 byte scale). */
const CJK_VISUAL_WEIGHT = 2.5;
const MIN_WEIGHT_RATE = 24;
const MAX_WEIGHT_RATE = 1200;
const INIT_MIN_WEIGHT_RATE = 48;
const INIT_MAX_WEIGHT_RATE = 320;

export type DripPhase = "streaming" | "holding-table" | "draining" | "done";

export interface DripStepInput {
  readonly text: string;
  readonly live: boolean;
  readonly nowMs: number;
  /** Snap straight to `text.length` (e.g. reduced-motion or test bypass). */
  readonly instant?: boolean;
  /** Coalesce mid-stream updates at <= 30 Hz (e.g. hidden/background tab). */
  readonly coalesce?: boolean;
  /** Nominal display frame step in ms (defaults to ~16.67 ms). */
  readonly stepMs?: number;
}

export interface DripStepResult {
  readonly shown: number;
  readonly shownChanged: boolean;
  readonly phase: DripPhase;
  /** Milliseconds until next meaningful visual boundary, or `null` when disarmed/idle. */
  readonly nextWakeMs: number | null;
}

/**
 * Never slice a UTF-16 surrogate pair (e.g. emoji or supplementary CJK) in half.
 */
export function snapToSafeCodepointEnd(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const prevCode = text.charCodeAt(idx - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return Math.min(text.length, idx + 1);
  }
  return idx;
}

function snapToSafeCodepointFloor(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const prevCode = text.charCodeAt(idx - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return idx - 1;
  }
  return idx;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
    (code >= 0x3400 && code <= 0x4dbf) || // CJK Unified Ideographs Ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0x3000 && code <= 0x303f) || // CJK Symbols & Punctuation
    (code >= 0xff00 && code <= 0xffef) // Fullwidth forms
  );
}

function charVisualWeight(code: number): number {
  return isCjkCode(code) ? CJK_VISUAL_WEIGHT : 1;
}

/** Average visual weight per UTF-16 unit over `text[start..end]` (bounded O(min(len, 96)) sample). */
export function measureVisualWeight(text: string, start: number, end: number): number {
  const s = Math.max(0, Math.min(start, text.length));
  const e = Math.max(s, Math.min(end, text.length));
  const span = e - s;
  if (span === 0) return 0;
  if (span <= 96) {
    let w = 0;
    for (let i = s; i < e; i++) {
      w += charVisualWeight(text.charCodeAt(i));
    }
    return w;
  }
  // Fast uniform stride sample for very long spans
  const samples = 64;
  let w = 0;
  for (let k = 0; k < samples; k++) {
    const idx = s + Math.floor((k * span) / samples);
    w += charVisualWeight(text.charCodeAt(idx));
  }
  return (w / samples) * span;
}

function isWordSepCode(code: number): boolean {
  return (
    code === 32 || // ' '
    code === 10 || // '\n'
    code === 9 || // '\t'
    code === 13 || // '\r'
    code === 46 || // '.'
    code === 44 || // ','
    code === 33 || // '!'
    code === 63 || // '?'
    code === 59 || // ';'
    code === 58 || // ':'
    code === 41 || // ')'
    code === 93 || // ']'
    isCjkCode(code)
  );
}

/**
 * True when `line` (already trimmed) is a dangling Markdown block prefix that
 * would flash an empty heading, list marker, horizontal rule, fence opener, or
 * bare table separator before real content lands.
 */
export function isBareBlockPrefix(line: string): boolean {
  if (!line) return true;
  if (/^#+$/.test(line)) return true;
  if (/^`+$/.test(line)) return true;
  if (/^~+$/.test(line)) return true;
  if (
    line === "-" ||
    line === "*" ||
    line === "+" ||
    line === ">" ||
    line === "|" ||
    line === "---" ||
    line === "***" ||
    line === "___"
  ) {
    return true;
  }
  const stem = line.endsWith(".") || line.endsWith(")") ? line.slice(0, -1) : line;
  if (stem.length > 0 && stem.length <= 4 && /^\d+$/.test(stem)) {
    return true;
  }
  if (line.startsWith("|") && /^[|\-: ]+$/.test(line)) {
    return true;
  }
  if ((line.startsWith("```") || line.startsWith("~~~")) && !line.includes(" ")) {
    return true;
  }
  return false;
}

/**
 * Seeds the first clean displayable word/clause of a freshly mounted stream so
 * an assistant bubble never flashes a 0-char empty padding box on frame 0.
 */
export function initialStreamSeed(text: string): number {
  if (!text) return 0;
  let i = 0;
  const len = text.length;
  while (i < len && isAsciiWhitespaceCode(text.charCodeAt(i))) i++;
  while (i < len && /^[#\-*+>0-9.)]$/.test(text[i]!)) i++;
  while (i < len && (text.charCodeAt(i) === 32 || text.charCodeAt(i) === 9)) i++;
  const cap = Math.min(i + 18, len);
  while (i < cap && !isAsciiWhitespaceCode(text.charCodeAt(i))) {
    i++;
    if (i < len && isCjkCode(text.charCodeAt(i - 1))) break;
  }
  i = snapToSafeCodepointEnd(text, i);
  return snapStreamSlice(text, i, false);
}

function isPrevLineTableRow(trimmedPrefix: string, lineStart: number): boolean {
  if (lineStart <= 0) return false;
  let prevEnd = lineStart - 1;
  while (
    prevEnd > 0 &&
    (trimmedPrefix.charCodeAt(prevEnd - 1) === 32 || trimmedPrefix.charCodeAt(prevEnd - 1) === 9)
  ) {
    prevEnd--;
  }
  const prevNl = trimmedPrefix.lastIndexOf("\n", prevEnd - 1);
  const prevLineStart = prevNl === -1 ? 0 : prevNl + 1;
  return trimmedPrefix.slice(prevLineStart, prevEnd).trim().startsWith("|");
}

/**
 * Snaps `target` back to a clean word boundary and strips any dangling bare
 * block prefix or incomplete trailing GFM table row so Markdown blocks never
 * mount half-empty or jitter while streaming.
 */
export function snapStreamSlice(
  text: string,
  target: number,
  allowPartialTable: boolean,
): number {
  const len = text.length;
  let n = snapToSafeCodepointFloor(text, Math.max(0, Math.min(target, len)));
  if (n === 0) return 0;

  // Word-boundary snap for normal Latin/ASCII tokens (<= 16 chars).
  // Long unbroken tokens (URLs, hashes, base64 > 16 chars) and CJK ideographs
  // flow continuously without stalling for 16 chars.
  if (n < len) {
    const nextCode = text.charCodeAt(n);
    const prevCode = text.charCodeAt(n - 1);
    if (!isAsciiWhitespaceCode(nextCode) && !isCjkCode(nextCode) && !isCjkCode(prevCode)) {
      let w = n;
      for (let steps = 0; steps < WORD_SNAP_LIMIT; steps++) {
        if (w === 0 || isWordSepCode(text.charCodeAt(w - 1))) break;
        w--;
      }
      if (w > 0 && n - w < WORD_SNAP_LIMIT) {
        let tokenEnd = n;
        const limitEnd = Math.min(len, w + WORD_SNAP_LIMIT + 1);
        while (tokenEnd < limitEnd && !isWordSepCode(text.charCodeAt(tokenEnd))) {
          tokenEnd++;
        }
        const tokenFitsWordLimit = tokenEnd - w <= WORD_SNAP_LIMIT || tokenEnd === len;
        if (tokenFitsWordLimit) {
          n = snapToSafeCodepointFloor(text, w);
        }
      }
    }
  }

  // Hold back an incomplete trailing Markdown table row (`| ...` without closing `\n`)
  // until either `\n` arrives or `DRIP_TABLE_HOLD_MAX_MS` elapses.
  if (!allowPartialTable && n > 0) {
    const curNl = text.lastIndexOf("\n", n - 1);
    const curLs = curNl === -1 ? 0 : curNl + 1;
    if (
      text.slice(curLs, n).trimStart().startsWith("|") &&
      n - curLs < DRIP_TABLE_LONG_ROW_CHARS
    ) {
      n = Math.max(0, curLs - 1);
    }
  }

  // Strip trailing bare Markdown block prefixes so headings/lists/fences never flash empty.
  while (n > 0) {
    let trimmedEnd = n;
    while (
      trimmedEnd > 0 &&
      (text.charCodeAt(trimmedEnd - 1) === 32 || text.charCodeAt(trimmedEnd - 1) === 9)
    ) {
      trimmedEnd--;
    }
    if (trimmedEnd === 0) return 0;
    const nl = text.lastIndexOf("\n", trimmedEnd - 1);
    const ls = nl === -1 ? 0 : nl + 1;
    const last = text.slice(ls, trimmedEnd).trim();
    const isLoneTableHeader =
      !allowPartialTable &&
      last.startsWith("|") &&
      last.length < DRIP_TABLE_LONG_ROW_CHARS &&
      !isPrevLineTableRow(text.slice(0, trimmedEnd), ls);
    if (isBareBlockPrefix(last) || isLoneTableHeader) {
      if (ls === 0) return 0;
      n = Math.max(0, ls - 1);
      continue;
    }
    break;
  }

  return n;
}

/**
 * Smallest offset in `(target + 1)..=text.length` where `snapStreamSlice`
 * advances past `shown`, allowing sub-word frames to sleep straight to the
 * next revealable boundary.
 */
export function nextRevealOffset(
  text: string,
  target: number,
  shown: number,
  allowPartialTable: boolean,
): number {
  const len = text.length;
  if (target >= len) return len;
  let k = snapToSafeCodepointEnd(text, target + 1);
  for (let attempt = 0; attempt < 4; attempt++) {
    k = snapToSafeCodepointEnd(text, k);
    if (k >= len) return len;

    let sep: number | null = null;
    let w = k;
    for (let steps = 0; steps < WORD_SNAP_LIMIT; steps++) {
      if (w === 0) break;
      if (isWordSepCode(text.charCodeAt(w - 1))) {
        sep = w;
        break;
      }
      w--;
    }

    let m = k;
    if (sep !== null && sep < k) {
      const cap = Math.min(sep + WORD_SNAP_LIMIT, len);
      let pos = k;
      while (
        pos < cap &&
        !isAsciiWhitespaceCode(text.charCodeAt(pos)) &&
        !isWordSepCode(text.charCodeAt(pos - 1))
      ) {
        pos++;
      }
      m = snapToSafeCodepointEnd(text, pos);
    }

    if (m >= len || snapStreamSlice(text, m, allowPartialTable) > shown) {
      return Math.min(m, len);
    }

    const nlPrev = text.lastIndexOf("\n", Math.max(0, m - 1));
    const ls = nlPrev === -1 ? 0 : nlPrev + 1;
    const lineRest = text.slice(ls, m).trimStart();
    const nlNextRaw = text.indexOf("\n", m);
    const nlNext = nlNextRaw === -1 ? len : nlNextRaw;

    if (!lineRest) {
      let nonWs = m;
      while (nonWs < nlNext && isAsciiWhitespaceCode(text.charCodeAt(nonWs))) nonWs++;
      m = nonWs;
    } else if (!allowPartialTable && lineRest.startsWith("|")) {
      const probe = Math.min(nlNext, Math.max(m, ls + DRIP_TABLE_LONG_ROW_CHARS));
      if (probe > m && probe < nlNext) {
        k = probe;
        continue;
      }
      m = nlNext;
    }
    k = m + 1;
  }
  return snapToSafeCodepointEnd(text, Math.min(k, len));
}

export class AdaptiveDripEngine {
  phase: DripPhase;
  /** Fractional character cursor (`shown <= cursor <= lastLen`). */
  cursor: number;
  /** Smoothed reveal speed in visual-weight units/sec (CJK=2.5, ASCII=1.0). */
  rate: number;
  /** EMA arrival speed in visual-weight units/sec. */
  arrRate: number;
  lastLen: number;
  lastArrivalMs: number;
  emaBatchDtSec: number;
  lastTickMs: number;
  shown: number;
  private hasObservedArrival: boolean;
  private drainStartedAtMs = 0;
  private drainFrom = 0;
  private tableReleaseAtMs = 0;
  private lastText = "";

  constructor(initialText: string, nowMs: number, live = true) {
    const len = initialText.length;
    const initWeight = measureVisualWeight(initialText, 0, len);
    const initRate = Math.min(INIT_MAX_WEIGHT_RATE, Math.max(INIT_MIN_WEIGHT_RATE, initWeight / 0.14));
    this.phase = live ? "streaming" : "done";
    this.cursor = len;
    this.shown = len;
    this.lastLen = len;
    this.lastText = initialText;
    this.rate = initRate;
    this.arrRate = initRate;
    this.lastArrivalMs = nowMs;
    this.emaBatchDtSec = 0.08;
    this.lastTickMs = nowMs;
    this.hasObservedArrival = false;
  }

  /** Number of characters currently revealed by the drip engine. */
  get shownLength(): number {
    return this.shown;
  }

  /** Remaining unrevealed buffer in visual-weight units (used by adaptive scroll follow). */
  get backlogWeight(): number {
    const remainingChars = Math.max(0, this.lastLen - this.cursor);
    if (remainingChars <= 0) return 0;
    const floorIdx = Math.min(this.lastLen, Math.floor(this.cursor));
    const avgWeight =
      Math.max(1, measureVisualWeight(this.lastText, floorIdx, this.lastLen) / Math.max(1, this.lastLen - floorIdx));
    return remainingChars * avgWeight;
  }

  snapToEnd(text: string, nowMs: number, live: boolean): void {
    const len = text.length;
    this.cursor = len;
    this.shown = len;
    this.lastLen = len;
    this.lastText = text;
    this.lastArrivalMs = nowMs;
    this.lastTickMs = nowMs;
    this.phase = live ? "streaming" : "done";
  }

  /**
   * Records a newly arrived `text` snapshot from React state without double-integrating
   * an unaligned mid-frame `dt`, keeping frame progression owned cleanly by `step()`.
   */
  ingest(input: DripStepInput): DripStepResult {
    const {
      text,
      live,
      nowMs,
      instant = false,
      coalesce = false,
      stepMs = DRIP_FRAME_STEP_MS,
    } = input;
    const len = text.length;
    const isAppend = text.startsWith(this.lastText);
    const jumpSize = len - this.shown;
    const isSnapshotJump = jumpSize >= DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS;

    if (instant || !isAppend || len < this.lastLen || isSnapshotJump) {
      const shownChanged = this.shown !== len;
      this.snapToEnd(text, nowMs, live);
      return { shown: this.shown, shownChanged, phase: this.phase, nextWakeMs: null };
    }

    if (!live) {
      if (coalesce || this.shown >= len) {
        const shownChanged = this.shown !== len;
        this.snapToEnd(text, nowMs, false);
        return { shown: this.shown, shownChanged, phase: this.phase, nextWakeMs: null };
      }
      if (len > this.lastLen) {
        this.recordArrival(text, nowMs);
      }
      if (this.phase !== "draining") {
        this.phase = "draining";
        this.drainStartedAtMs = nowMs;
        this.drainFrom = this.shown;
      }
      return {
        shown: this.shown,
        shownChanged: false,
        phase: this.phase,
        nextWakeMs: stepMs,
      };
    }

    if (coalesce) {
      return this.stepCoalesced(text, live, nowMs);
    }

    // Fresh turn starting from empty: seed first clean displayable word immediately
    // so frame 0 never mounts as a 0-char empty box, then drip the rest smoothly.
    if (this.lastLen === 0 && this.shown === 0 && len > 0 && len <= DRIP_INITIAL_SEED_MAX_CHARS) {
      const seed = initialStreamSeed(text);
      const addedWeight = measureVisualWeight(text, 0, len);
      const initRate = Math.min(
        INIT_MAX_WEIGHT_RATE,
        Math.max(INIT_MIN_WEIGHT_RATE, addedWeight / 0.14),
      );
      this.cursor = seed;
      this.shown = seed;
      this.lastLen = len;
      this.lastText = text;
      this.rate = initRate;
      this.arrRate = initRate;
      this.lastArrivalMs = nowMs;
      this.lastTickMs = nowMs;
      this.hasObservedArrival = true;
      this.phase = "streaming";
      const nextWakeMs =
        this.cursor < len
          ? this.wakeMsToBoundary(text, len, nowMs, nextRevealOffset(text, seed, seed, false), stepMs)
          : null;
      return { shown: this.shown, shownChanged: seed > 0, phase: this.phase, nextWakeMs };
    }

    const wasCaughtUp = this.cursor >= this.lastLen && this.phase !== "holding-table";
    if (len > this.lastLen) {
      this.recordArrival(text, nowMs);
      if (wasCaughtUp) {
        this.lastTickMs = nowMs;
      }
      if (this.phase === "holding-table") {
        this.phase = "streaming";
      }
    }

    if (this.cursor < len) {
      return {
        shown: this.shown,
        shownChanged: false,
        phase: this.phase,
        nextWakeMs: stepMs,
      };
    }
    if (this.phase === "holding-table") {
      return {
        shown: this.shown,
        shownChanged: false,
        phase: this.phase,
        nextWakeMs: Math.max(1, this.tableReleaseAtMs - nowMs + WAKE_MARGIN_MS),
      };
    }
    return { shown: this.shown, shownChanged: false, phase: this.phase, nextWakeMs: null };
  }

  step(input: DripStepInput): DripStepResult {
    const {
      text,
      live,
      nowMs,
      instant = false,
      coalesce = false,
      stepMs = DRIP_FRAME_STEP_MS,
    } = input;
    const len = text.length;
    const isAppend = text.startsWith(this.lastText);
    const jumpSize = len - this.shown;
    const isSnapshotJump = jumpSize >= DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS;

    if (instant || !isAppend || len < this.lastLen || isSnapshotJump) {
      const shownChanged = this.shown !== len;
      this.snapToEnd(text, nowMs, live);
      return { shown: this.shown, shownChanged, phase: this.phase, nextWakeMs: null };
    }

    if (coalesce) {
      return this.stepCoalesced(text, live, nowMs);
    }

    if (!live && this.shown >= len) {
      this.snapToEnd(text, nowMs, false);
      return { shown: this.shown, shownChanged: false, phase: "done", nextWakeMs: null };
    }

    const wasBehind =
      (this.phase === "streaming" && this.cursor < this.lastLen) ||
      (this.phase === "draining" && this.shown < this.lastLen);
    const stalled = live && wasBehind && nowMs - this.lastTickMs > DRIP_STALL_SNAP_MS;

    // Fresh turn starting from empty
    if (live && this.lastLen === 0 && this.shown === 0 && len > 0 && len <= DRIP_INITIAL_SEED_MAX_CHARS) {
      return this.ingest(input);
    }

    if (len > this.lastLen) {
      this.recordArrival(text, nowMs);
    }

    if ((!live || stalled) && this.shown < len) {
      if (this.phase !== "draining") {
        this.phase = "draining";
        this.drainStartedAtMs = nowMs;
        this.drainFrom = this.shown;
      }
    } else if (this.phase === "draining" && this.shown < len) {
      // Keep draining smoothly across 90ms recovery window.
    } else {
      this.phase = "streaming";
    }

    const dtMs = wasBehind
      ? Math.min(DRIP_MAX_STREAM_DT_MS, Math.max(0, nowMs - this.lastTickMs))
      : 0;
    this.lastTickMs = nowMs;

    let target: number;
    if (this.phase === "draining") {
      if (nowMs >= this.drainStartedAtMs + DRIP_DRAIN_MS) {
        this.cursor = len;
        target = len;
      } else {
        const frac = Math.min(1, Math.max(0, (nowMs - this.drainStartedAtMs) / DRIP_DRAIN_MS));
        const c = this.drainFrom + (len - this.drainFrom) * frac;
        this.cursor = Math.min(len, Math.max(this.cursor, c));
        target = Math.floor(this.cursor);
      }
    } else {
      if (this.cursor < len && dtMs > 0) {
        const next = this.advanceStreaming(text, len, nowMs, dtMs / 1000);
        this.arrRate = next.arrRate;
        this.rate = next.rate;
        this.cursor = next.cursor;
      }
      target = Math.floor(this.cursor);
    }

    const quietRelease =
      target >= len && nowMs - this.lastArrivalMs >= DRIP_TABLE_HOLD_MAX_MS;
    const draining = this.phase === "draining";
    const snapped =
      target >= len && draining
        ? len
        : Math.max(
            Math.min(this.shown, len),
            snapStreamSlice(text, target, quietRelease || draining),
          );

    if (
      this.phase === "streaming" &&
      target >= len &&
      !quietRelease &&
      snapped < snapStreamSlice(text, len, true)
    ) {
      this.phase = "holding-table";
      this.tableReleaseAtMs = this.lastArrivalMs + DRIP_TABLE_HOLD_MAX_MS;
    }

    const shownChanged = snapped !== this.shown;
    this.shown = snapped;
    if (this.shown >= len) {
      this.phase = live ? "streaming" : "done";
    }

    let nextWakeMs: number | null = null;
    if (this.phase === "streaming" && this.cursor < len) {
      const nextK = nextRevealOffset(text, target, this.shown, quietRelease);
      nextWakeMs = this.wakeMsToBoundary(text, len, nowMs, nextK, stepMs);
    } else if (this.phase === "holding-table") {
      nextWakeMs = Math.max(1, this.tableReleaseAtMs - nowMs + WAKE_MARGIN_MS);
    } else if (this.phase === "draining" && this.shown < len) {
      const rem = Math.max(0, this.drainStartedAtMs + DRIP_DRAIN_MS - nowMs);
      const nextK = nextRevealOffset(text, target, this.shown, true);
      if (nextK >= len || len <= this.drainFrom) {
        nextWakeMs = Math.max(stepMs, rem + WAKE_MARGIN_MS);
      } else {
        const frac = (nextK - this.drainFrom) / (len - this.drainFrom);
        const toNext =
          Math.max(0, this.drainStartedAtMs + frac * DRIP_DRAIN_MS - nowMs) + WAKE_MARGIN_MS;
        nextWakeMs = Math.min(rem + WAKE_MARGIN_MS, Math.max(stepMs, toNext));
      }
    }

    return {
      shown: this.shown,
      shownChanged,
      phase: this.phase,
      nextWakeMs,
    };
  }

  private recordArrival(text: string, nowMs: number): void {
    const len = text.length;
    const addedWeight = measureVisualWeight(text, this.lastLen, len);
    if (!this.hasObservedArrival) {
      const burstRate = Math.min(
        INIT_MAX_WEIGHT_RATE,
        Math.max(INIT_MIN_WEIGHT_RATE, addedWeight / 0.14),
      );
      this.rate = burstRate;
      this.arrRate = burstRate;
      this.hasObservedArrival = true;
    } else {
      const gapSec = Math.min(0.4, Math.max(0.025, (nowMs - this.lastArrivalMs) / 1000));
      const instRate = Math.min(MAX_WEIGHT_RATE, Math.max(MIN_WEIGHT_RATE, addedWeight / gapSec));
      const weight = 1 - Math.exp(-gapSec / 0.32);
      this.arrRate += (instRate - this.arrRate) * weight;
      this.emaBatchDtSec = this.emaBatchDtSec * 0.65 + gapSec * 0.35;
    }
    this.lastArrivalMs = nowMs;
    this.lastLen = len;
    this.lastText = text;
  }

  /**
   * Continuous leaky-bucket integration in visual-weight space (`CJK = 2.5`, `ASCII = 1.0`).
   * Preserves an adaptive ~80–200 ms visual buffer so batched chunks glide seamlessly
   * across arrivals instead of snapping in 1–2 frames.
   */
  private advanceStreaming(
    text: string,
    len: number,
    atMs: number,
    dtSec: number,
  ): { arrRate: number; rate: number; cursor: number } {
    const quietThresholdSec = this.emaBatchDtSec * 1.25;
    const sinceArrivalSec = (atMs - this.lastArrivalMs) / 1000;
    const dtPost = Math.min(Math.max(dtSec, 0), Math.max(0, sinceArrivalSec - quietThresholdSec));
    const arrRate =
      dtPost > 0
        ? Math.max(MIN_WEIGHT_RATE, this.arrRate * Math.exp(-dtPost / 0.5))
        : this.arrRate;

    const remainingChars = len - this.cursor;
    const floorIdx = Math.min(len, Math.floor(this.cursor));
    const avgWeight =
      remainingChars > 0
        ? Math.max(1, measureVisualWeight(text, floorIdx, len) / Math.max(1, len - floorIdx))
        : 1;
    const backlogWeight = remainingChars * avgWeight;

    // Adaptive smoothing cushion (80–220ms) and catch-up tau (120–300ms)
    const tau = Math.min(0.3, Math.max(0.12, this.emaBatchDtSec * 2.0));
    const cDes = arrRate * Math.min(0.22, Math.max(0.08, this.emaBatchDtSec * 1.15));
    const vTarget =
      backlogWeight >= cDes
        ? arrRate + (backlogWeight - cDes) / tau
        : Math.max(arrRate * (backlogWeight / Math.max(cDes, 12)), backlogWeight / tau, 18);

    const smoothTau = vTarget > this.rate ? 0.085 : 0.18;
    const alpha = dtSec > 0 ? 1 - Math.exp(-dtSec / smoothTau) : 0;
    const rate = this.rate + (vTarget - this.rate) * alpha;
    const charDelta = dtSec > 0 ? (rate * dtSec) / avgWeight : 0;
    const cursor = dtSec > 0 ? Math.min(len, this.cursor + charDelta) : this.cursor;
    return { arrRate, rate, cursor };
  }

  /**
   * 10-step monotonic bisection to find the earliest delay in `[stepMs, 120ms]`
   * where `cursor` crosses `nextK`, avoiding empty sub-word wakes.
   */
  private wakeMsToBoundary(
    text: string,
    len: number,
    nowMs: number,
    nextK: number,
    stepMs: number,
  ): number {
    const maxWait = Math.max(DRIP_MAX_BOUNDARY_WAIT_MS, stepMs);
    const goal = Math.min(nextK, len);
    const reaches = (dtMs: number) =>
      this.advanceStreaming(text, len, nowMs + dtMs, dtMs / 1000).cursor >= goal;

    const minProbe = Math.max(0, stepMs - WAKE_MARGIN_MS);
    if (reaches(minProbe)) return stepMs;

    const maxProbe = Math.max(minProbe, maxWait - WAKE_MARGIN_MS);
    if (!reaches(maxProbe)) return maxWait;

    let lo = minProbe;
    let hi = maxProbe;
    for (let i = 0; i < 10; i++) {
      const mid = 0.5 * (lo + hi);
      if (reaches(mid)) hi = mid;
      else lo = mid;
    }
    return Math.min(maxWait, Math.max(stepMs, hi + WAKE_MARGIN_MS));
  }

  private stepCoalesced(text: string, live: boolean, nowMs: number): DripStepResult {
    const len = text.length;
    if (!live) {
      const shownChanged = this.shown !== len;
      this.snapToEnd(text, nowMs, false);
      return { shown: this.shown, shownChanged, phase: "done", nextWakeMs: null };
    }
    if (len > this.lastLen) {
      this.lastArrivalMs = nowMs;
      this.lastLen = len;
      this.lastText = text;
    }
    this.phase = "streaming";
    if (this.shown >= len) {
      this.cursor = len;
      return { shown: this.shown, shownChanged: false, phase: "streaming", nextWakeMs: null };
    }
    const nextDue = this.lastTickMs + DRIP_COALESCE_INTERVAL_MS;
    if (nowMs < this.lastTickMs || nowMs >= nextDue) {
      this.snapToEnd(text, nowMs, true);
      return { shown: this.shown, shownChanged: true, phase: "streaming", nextWakeMs: null };
    }
    return {
      shown: this.shown,
      shownChanged: false,
      phase: "streaming",
      nextWakeMs: nextDue - nowMs + WAKE_MARGIN_MS,
    };
  }
}
