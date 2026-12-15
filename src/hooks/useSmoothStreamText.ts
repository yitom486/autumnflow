import { useEffect, useMemo, useRef, useState } from "react";
import {
  createIncrementalComplexMarkdownScanner,
  paceComplexMarkdown,
  type MarkdownBlockRange,
} from "@/lib/streaming-markdown";

export const SMOOTHING_TIME_CONSTANT_MS = 60;
/**
 * Single-jump threshold (chars): a sudden arrival of >= 800 characters in one
 * update is a hydrated snapshot / reconnect catch-up (存量), NOT an incremental
 * LLM token delta (增量). Snap immediately instead of replaying old text.
 */
export const SNAPSHOT_SNAP_THRESHOLD_CHARS = 800;

const EMPTY_COMPLEX_RANGES: readonly MarkdownBlockRange[] = [];

/**
 * Exponential catch-up stream position (`1 - exp(-dt / 60ms)`):
 * - Keeps fractional progress so 60Hz, 120Hz, 180Hz, and 240Hz displays reveal
 *   at the exact same visual speed instead of accelerating on high-refresh panels.
 * - Snaps cleanly to `targetLen` once within 2 characters.
 */
export function computeNextStreamPosition(
  currentLen: number,
  targetLen: number,
  dtMs: number,
): number {
  if (targetLen <= currentLen) return targetLen;
  const remaining = targetLen - currentLen;
  if (remaining <= 2) return targetLen;
  return currentLen - remaining * Math.expm1(-Math.max(dtMs, 0) / SMOOTHING_TIME_CONSTANT_MS);
}

/**
 * Never slice a UTF-16 surrogate pair (e.g. emoji or supplementary CJK) in half.
 */
export function snapToSafeCodepointEnd(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(idx, text.length));
  const prevCode = text.charCodeAt(idx - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return Math.min(text.length, idx + 1);
  }
  return idx;
}

export interface UseSmoothStreamTextOptions {
  /** Override test-env short-circuit when unit-testing the rAF smoother directly. */
  forceEnable?: boolean;
}

/**
 * Monotonic, non-replaying, refresh-rate-independent smooth stream hook:
 * - Initializes to `text.length` on mount so switching conversations or
 *   reconnecting mid-turn NEVER replays already-visible text from character 0.
 * - Smoothly eases newly appended prose via native `requestAnimationFrame`
 *   (`τ = 60ms`), committing at the display's full dynamic frame rate (60Hz /
 *   120Hz / 144Hz / 240Hz) with zero hardcoded interval caps.
 * - Releases complex Markdown blocks (fenced code, GFM tables, display math)
 *   cleanly per frame via `paceComplexMarkdown` without fixed 32ms sleeps.
 * - Immediately returns full `text` synchronously when `isStreaming` becomes
 *   false or when the string contracts (e.g. turn completion partitioning).
 */
export function useSmoothStreamText(
  text: string,
  isStreaming: boolean,
  options?: UseSmoothStreamTextOptions,
): string {
  const [displayedLen, setDisplayedLen] = useState<number>(() => text.length);
  const displayedLenRef = useRef(displayedLen);
  const positionRef = useRef(displayedLen);
  const scanComplexRangesRef = useRef<((markdown: string) => MarkdownBlockRange[]) | null>(null);
  if (scanComplexRangesRef.current === null) {
    scanComplexRangesRef.current = createIncrementalComplexMarkdownScanner();
  }
  const complexRanges = useMemo(
    () => (isStreaming ? scanComplexRangesRef.current!(text) : EMPTY_COMPLEX_RANGES),
    [text, isStreaming],
  );
  const targetRef = useRef({ text, complexRanges });
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const lastPaintTimeRef = useRef<number>(-Infinity);

  const bypassInTest = !options?.forceEnable && process.env.NODE_ENV === "test";

  useEffect(() => {
    const prevText = targetRef.current.text;
    const isAppend = text.startsWith(prevText);
    const jumpSize = text.length - displayedLenRef.current;
    const isSnapshotJump = jumpSize >= SNAPSHOT_SNAP_THRESHOLD_CHARS;
    targetRef.current = { text, complexRanges };

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (
      bypassInTest ||
      !isStreaming ||
      !isAppend ||
      isSnapshotJump ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      reducedMotion
    ) {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      displayedLenRef.current = text.length;
      positionRef.current = text.length;
      lastPaintTimeRef.current = -Infinity;
      setDisplayedLen(text.length);
      return;
    }

    if (displayedLenRef.current >= text.length) {
      return;
    }

    if (rafRef.current !== null) {
      return;
    }

    lastFrameTimeRef.current = performance.now();
    const tick = (now: number) => {
      const { text: target, complexRanges: ranges } = targetRef.current;
      const cur = displayedLenRef.current;
      if (cur >= target.length) {
        rafRef.current = null;
        return;
      }
      const dt = Math.max(0, now - lastFrameTimeRef.current);
      lastFrameTimeRef.current = now;
      const nextPosition = computeNextStreamPosition(positionRef.current, target.length, dt);
      const elapsedSincePaint = now - lastPaintTimeRef.current;
      const pacedPosition = paceComplexMarkdown(
        ranges,
        cur,
        nextPosition,
        elapsedSincePaint,
      );
      const safeNext = snapToSafeCodepointEnd(target, Math.floor(pacedPosition));
      positionRef.current = Math.max(pacedPosition, safeNext);
      if (safeNext > cur) {
        displayedLenRef.current = safeNext;
        lastPaintTimeRef.current = now;
        setDisplayedLen(safeNext);
      }

      if (displayedLenRef.current < target.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [text, complexRanges, isStreaming, bypassInTest]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  if (bypassInTest || !isStreaming || displayedLen >= text.length) {
    return text;
  }
  return text.slice(0, snapToSafeCodepointEnd(text, displayedLen));
}
