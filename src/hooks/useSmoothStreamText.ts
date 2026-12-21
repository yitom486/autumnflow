import { useEffect, useRef, useState } from "react";
import {
  AdaptiveDripEngine,
  DRIP_FRAME_STEP_MS,
  DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS,
  snapToSafeCodepointEnd,
} from "@/lib/adaptive-drip";

export const SMOOTHING_TIME_CONSTANT_MS = 60;
/**
 * Single-jump threshold (chars): a sudden arrival of >= 800 characters in one
 * update is a hydrated snapshot / reconnect catch-up (存量), NOT an incremental
 * LLM token delta (增量). Snap immediately instead of replaying old text.
 */
export const SNAPSHOT_SNAP_THRESHOLD_CHARS = DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS;

export { snapToSafeCodepointEnd };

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

export interface UseSmoothStreamTextOptions {
  /** Override test-env short-circuit when unit-testing the rAF smoother directly. */
  forceEnable?: boolean;
}

const TIMER_WAKE_THRESHOLD_MS = 24;

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

/**
 * Causal Adaptive Drip streaming reveal hook (inspired by OpenCode's Rust `line_reveal`):
 * - Initializes to `text.length` on mount so switching conversations or
 *   reconnecting mid-turn NEVER replays already-visible text from character 0.
 * - Tracks incoming delta arrival rate (`arrRate`) and batch cadence (`emaBatchDt`)
 *   with a continuous leaky-bucket controller so 30–100 ms server batches glide at
 *   steady velocity instead of pulsing fast-then-stalling.
 * - Snaps cleanly to word boundaries (while letting CJK & long URLs flow fluidly),
 *   strips dangling bare Markdown block prefixes (`###`, `-`, `` ``` ``, `| --- |`),
 *   and holds incomplete trailing GFM table rows up to 180 ms until `\n` lands.
 * - Uses boundary-aligned wake scheduling: runs on native `requestAnimationFrame`
 *   during active flow and sleeps via `setTimeout` across sub-word / table-hold
 *   gaps, disarming completely (0% CPU) once caught up.
 * - Immediately returns full `text` synchronously when `isStreaming` becomes
 *   false, when `prefers-reduced-motion` is set, on snapshot jumps (>= 800 chars),
 *   or on text contraction.
 */
export function useSmoothStreamText(
  text: string,
  isStreaming: boolean,
  options?: UseSmoothStreamTextOptions,
): string {
  const [displayedLen, setDisplayedLen] = useState<number>(() => text.length);
  const engineRef = useRef<AdaptiveDripEngine | null>(null);
  if (engineRef.current === null) {
    const initNow = typeof performance !== "undefined" ? performance.now() : Date.now();
    engineRef.current = new AdaptiveDripEngine(text, initNow, isStreaming);
  }
  const latestRef = useRef({ text, isStreaming });
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const bypassInTest = !options?.forceEnable && process.env.NODE_ENV === "test";

  useEffect(() => {
    latestRef.current = { text, isStreaming };
    const engine = engineRef.current!;

    const cancelScheduled = () => {
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (timerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();

    if (
      bypassInTest ||
      !isStreaming ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      reducedMotion
    ) {
      cancelScheduled();
      engine.snapToEnd(text, nowMs, isStreaming);
      setDisplayedLen(text.length);
      return;
    }

    const scheduleNext = (nextWakeMs: number | null) => {
      if (nextWakeMs === null) {
        return;
      }
      if (nextWakeMs > TIMER_WAKE_THRESHOLD_MS) {
        if (timerRef.current !== null || rafRef.current !== null) return;
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (rafRef.current !== null) return;
          rafRef.current = window.requestAnimationFrame(tick);
        }, Math.ceil(nextWakeMs));
        return;
      }
      if (rafRef.current !== null) return;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      rafRef.current = window.requestAnimationFrame(tick);
    };

    const tick = (frameNow: number) => {
      rafRef.current = null;
      const { text: currentText, isStreaming: currentLive } = latestRef.current;
      const result = engine.step({
        text: currentText,
        live: currentLive,
        nowMs: frameNow,
        coalesce: isDocumentHidden(),
        stepMs: DRIP_FRAME_STEP_MS,
      });
      if (result.shownChanged) {
        setDisplayedLen(result.shown);
      }
      scheduleNext(result.nextWakeMs);
    };

    // Cancel any coarse boundary sleep timer when fresh text arrives so new deltas
    // never wait behind a stale table-hold or quiet-gap sleep.
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const immediate = engine.step({
      text,
      live: true,
      nowMs,
      coalesce: isDocumentHidden(),
      stepMs: DRIP_FRAME_STEP_MS,
    });
    if (immediate.shownChanged) {
      setDisplayedLen(immediate.shown);
    }
    if (immediate.nextWakeMs === null) {
      cancelScheduled();
    } else {
      scheduleNext(immediate.nextWakeMs);
    }
  }, [text, isStreaming, bypassInTest]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (timerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  if (bypassInTest || !isStreaming || displayedLen >= text.length) {
    return text;
  }
  return text.slice(0, snapToSafeCodepointEnd(text, displayedLen));
}
