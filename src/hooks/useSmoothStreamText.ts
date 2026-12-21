import { useEffect, useRef, useState } from "react";
import {
  AdaptiveDripEngine,
  DRIP_FRAME_STEP_MS,
  DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS,
  snapToSafeCodepointEnd,
  type DripPhase,
} from "@/lib/adaptive-drip";
import { reportStreamPacing, resetStreamPacing } from "@/lib/scroll-follow";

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

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function clockNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Causal Adaptive Drip streaming reveal hook (inspired by OpenCode's Rust `line_reveal`,
 * calibrated in visual-weight units for CJK + Latin):
 * - Initializes to `text.length` on mount so switching conversations or
 *   reconnecting mid-turn NEVER replays already-visible text from character 0.
 * - Tracks incoming delta arrival rate (`arrRate`) and batch cadence (`emaBatchDt`)
 *   in visual-weight units (`CJK = 2.5`, `ASCII = 1.0`) with an adaptive ~80–200 ms
 *   smoothing buffer so 30–120 ms server batches glide continuously without pulsing.
 * - Snaps cleanly to word boundaries (while letting CJK & long URLs flow fluidly),
 *   strips dangling bare Markdown block prefixes (`###`, `-`, `` ``` ``, `| --- |`),
 *   and holds incomplete trailing GFM table rows up to 180 ms until `\n` lands.
 * - Runs on native vsync-locked `requestAnimationFrame` during active flow, sleeps via
 *   `setTimeout` only across coarse `holding-table` waits, and disarms completely
 *   (0% CPU) once caught up.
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
    engineRef.current = new AdaptiveDripEngine(text, clockNow(), isStreaming);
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

    const nowMs = clockNow();

    if (
      bypassInTest ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      reducedMotion ||
      (!isStreaming && engine.shownLength >= text.length)
    ) {
      cancelScheduled();
      engine.snapToEnd(text, nowMs, isStreaming);
      if (!isStreaming) resetStreamPacing();
      setDisplayedLen(text.length);
      return;
    }

    const scheduleNext = (phase: DripPhase, nextWakeMs: number | null) => {
      if (nextWakeMs === null) {
        return;
      }
      // Only sleep on coarse setTimeout while holding an incomplete trailing GFM table row;
      // keep active prose strictly vsync-locked on native requestAnimationFrame.
      if (phase === "holding-table" && nextWakeMs > 24) {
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

    const tick = () => {
      rafRef.current = null;
      const { text: currentText, isStreaming: currentLive } = latestRef.current;
      const tickNow = clockNow();
      const result = engine.step({
        text: currentText,
        live: currentLive,
        // Use a single consistent monotonic clock (performance.now) across ingest() & tick()
        // so Chromium vsync vs performance.now skew never distorts dt.
        nowMs: tickNow,
        coalesce: isDocumentHidden(),
        stepMs: DRIP_FRAME_STEP_MS,
      });
      const stillActive = result.nextWakeMs !== null;
      if (stillActive) {
        reportStreamPacing(
          {
            active: true,
            visualRate: engine.rate,
            backlogWeight: engine.backlogWeight,
          },
          tickNow,
        );
      } else if (!currentLive) {
        resetStreamPacing();
      } else {
        reportStreamPacing(
          {
            active: false,
            visualRate: engine.rate,
            backlogWeight: 0,
          },
          tickNow,
        );
      }
      if (result.shownChanged) {
        setDisplayedLen(result.shown);
      }
      scheduleNext(result.phase, result.nextWakeMs);
    };

    // Cancel any table-hold sleep timer immediately when fresh text arrives.
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const ingested = engine.ingest({
      text,
      live: isStreaming,
      nowMs,
      coalesce: isDocumentHidden(),
      stepMs: DRIP_FRAME_STEP_MS,
    });
    if (ingested.nextWakeMs !== null) {
      reportStreamPacing(
        {
          active: true,
          visualRate: engine.rate,
          backlogWeight: engine.backlogWeight,
        },
        nowMs,
      );
    } else if (!isStreaming) {
      resetStreamPacing();
    } else {
      reportStreamPacing(
        {
          active: false,
          visualRate: engine.rate,
          backlogWeight: 0,
        },
        nowMs,
      );
    }
    if (ingested.shownChanged) {
      setDisplayedLen(ingested.shown);
    }
    if (ingested.nextWakeMs === null) {
      cancelScheduled();
    } else {
      scheduleNext(ingested.phase, ingested.nextWakeMs);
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

  if (bypassInTest || displayedLen >= text.length) {
    return text;
  }
  return text.slice(0, snapToSafeCodepointEnd(text, displayedLen));
}
