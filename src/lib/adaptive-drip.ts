/**
 * Causal Adaptive Drip engine for streaming assistant text & reasoning.
 *
 * Adapted from OpenCode's Rust `line_reveal/{drip.rs, snap.rs}` architecture
 * and tailored for UTF-16 JavaScript, CJK prose, and Streamdown rendering:
 *
 * 1. Continuous leaky-bucket rate control:
 *    - Estimates real incoming arrival rate (`arrRate`) and batch cadence (`emaBatchDt`)
 *      from server delta bursts so 30ms–100ms transport batches smooth into steady,
 *      jerk-free visual motion instead of sawtooth burst-and-stall spikes.
 *    - Maintains a small adaptive shock-absorber buffer (`cDes`) and asymmetric
 *      second-order velocity smoothing (`65ms` accel / `140ms` decel).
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
 *    - Computes exact next reveal wake delay via 10-step monotonic bisection so
 *      sub-word or table-hold frames sleep directly to the next boundary instead of
 *      burning idle rAF ticks.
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
  while (prevEnd > 0 && (trimmedPrefix.charCodeAt(prevEnd - 1) === 32 || trimmedPrefix.charCodeAt(prevEnd - 1) === 9)) {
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
        // Only snap back when the full token itself fits within WORD_SNAP_LIMIT;
        // if the token ahead is already longer than WORD_SNAP_LIMIT (e.g. a URL
        // or long hash), don't freeze for 16 chars before advancing.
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
  cursor: number;
  rate: number;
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
    const initRate = Math.min(420, Math.max(90, len / 0.08));
    this.phase = live ? "streaming" : "done";
    this.cursor = len;
    this.shown = len;
    this.lastLen = len;
    this.lastText = initialText;
    this.rate = initRate;
    this.arrRate = initRate;
    this.lastArrivalMs = nowMs;
    this.emaBatchDtSec = 0.065;
    this.lastTickMs = nowMs;
    this.hasObservedArrival = false;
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

    if (instant || !live || !isAppend || len < this.lastLen || isSnapshotJump) {
      const shownChanged = this.shown !== len;
      this.snapToEnd(text, nowMs, live);
      return { shown: this.shown, shownChanged, phase: this.phase, nextWakeMs: null };
    }

    if (coalesce) {
      return this.stepCoalesced(text, live, nowMs);
    }

    const wasBehind =
      (this.phase === "streaming" && this.cursor < this.lastLen) ||
      (this.phase === "draining" && this.shown < this.lastLen);
    const stalled = wasBehind && nowMs - this.lastTickMs > DRIP_STALL_SNAP_MS;

    // Fresh turn starting from empty: seed first clean displayable word immediately
    // so frame 0 never mounts as a 0-char empty box, then drip the rest smoothly.
    if (this.lastLen === 0 && this.shown === 0 && len > 0 && len <= DRIP_INITIAL_SEED_MAX_CHARS) {
      const seed = initialStreamSeed(text);
      const initRate = Math.min(600, Math.max(120, len / 0.08));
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

    if (len > this.lastLen) {
      const added = len - this.lastLen;
      if (!this.hasObservedArrival) {
        // First real delta after a non-empty mount: calibrate directly to the live burst
        // instead of dragging along a stale pre-mount cold rate.
        const burstRate = Math.min(600, Math.max(120, added / 0.08));
        this.rate = Math.max(this.rate, burstRate);
        this.arrRate = Math.max(this.arrRate, burstRate);
        this.hasObservedArrival = true;
      } else {
        const gapSec = Math.min(0.35, Math.max(0.016, (nowMs - this.lastArrivalMs) / 1000));
        const instRate = Math.min(2400, Math.max(24, added / gapSec));
        const weight = 1 - Math.exp(-gapSec / 0.28);
        this.arrRate += (instRate - this.arrRate) * weight;
        this.emaBatchDtSec = this.emaBatchDtSec * 0.65 + gapSec * 0.35;
      }
      this.lastArrivalMs = nowMs;
      this.lastLen = len;
      this.lastText = text;
    }

    if (stalled && this.shown < len) {
      this.phase = "draining";
      this.drainStartedAtMs = nowMs;
      this.drainFrom = this.shown;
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
        const next = this.advanceStreaming(len, nowMs, dtMs / 1000);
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
      this.phase = "streaming";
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
        const toNext = Math.max(0, this.drainStartedAtMs + frac * DRIP_DRAIN_MS - nowMs) + WAKE_MARGIN_MS;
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

  /**
   * Continuous leaky-bucket integration for `dtSec` seconds at `atMs`.
   * Shared by `step()` and `wakeMsToBoundary()` so boundary wakes match the
   * exact cursor trajectory.
   */
  private advanceStreaming(
    len: number,
    atMs: number,
    dtSec: number,
  ): { arrRate: number; rate: number; cursor: number } {
    const quietThresholdSec = this.emaBatchDtSec * 1.25;
    const sinceArrivalSec = (atMs - this.lastArrivalMs) / 1000;
    const dtPost = Math.min(Math.max(dtSec, 0), Math.max(0, sinceArrivalSec - quietThresholdSec));
    const arrRate =
      dtPost > 0
        ? Math.max(24, this.arrRate * Math.exp(-dtPost / 0.45))
        : this.arrRate;

    const backlog = len - this.cursor;
    const tau = Math.min(0.26, Math.max(0.075, this.emaBatchDtSec * 1.45));
    const cDes = arrRate * Math.min(0.14, Math.max(0.025, this.emaBatchDtSec * 0.65));
    const vTarget =
      backlog >= cDes
        ? arrRate + (backlog - cDes) / tau
        : Math.max(arrRate * (backlog / Math.max(cDes, 8)), backlog / tau, 18);

    const smoothTau = vTarget > this.rate ? 0.065 : 0.14;
    const alpha = dtSec > 0 ? 1 - Math.exp(-dtSec / smoothTau) : 0;
    const rate = this.rate + (vTarget - this.rate) * alpha;
    const cursor = dtSec > 0 ? Math.min(len, this.cursor + rate * dtSec) : this.cursor;
    return { arrRate, rate, cursor };
  }

  /**
   * 10-step monotonic bisection to find the earliest delay in `[stepMs, 120ms]`
   * where `cursor` crosses `nextK`, avoiding empty sub-word wakes.
   */
  private wakeMsToBoundary(
    _text: string,
    len: number,
    nowMs: number,
    nextK: number,
    stepMs: number,
  ): number {
    const maxWait = Math.max(DRIP_MAX_BOUNDARY_WAIT_MS, stepMs);
    const goal = Math.min(nextK, len);
    const reaches = (dtMs: number) =>
      this.advanceStreaming(len, nowMs + dtMs, dtMs / 1000).cursor >= goal;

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
