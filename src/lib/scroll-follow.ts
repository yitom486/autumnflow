/**
 * Refresh-rate-independent scroll-follow physics (analytical 2nd-order
 * critically damped spring + buffer-aware adaptive speed + soft velocity cap)
 * and prepend anchor delta helpers.
 */

export const FOLLOW_TIME_CONSTANT_MS = 48;
export const FOLLOW_SNAP_PX = 0.75;
/** Minimum physical glide speed (px/s) on the legacy 1st-order helper's tail. */
const FOLLOW_MIN_SPEED_PX_PER_SEC = 180;

// ---------------------------------------------------------------------------
// Zero-allocation live streaming pacing signal (AdaptiveDrip -> StickToBottom)
// ---------------------------------------------------------------------------

export interface StreamPacingSnapshot {
  /** True while an assistant text stream is actively revealing tokens. */
  readonly active: boolean;
  /** Current reveal velocity in visual-weight units/sec (CJK = 2.5, ASCII = 1.0). */
  readonly visualRate: number;
  /** Unrevealed buffer in visual-weight units waiting behind the drip cursor. */
  readonly backlogWeight: number;
}

const STREAM_PACING_TTL_MS = 400;

let activePacing: {
  active: boolean;
  visualRate: number;
  backlogWeight: number;
  updatedAtMs: number;
} = {
  active: false,
  visualRate: 0,
  backlogWeight: 0,
  updatedAtMs: -Infinity,
};

function nowClock(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** Called by `useSmoothStreamText` on active frames (zero React state / zero re-renders). */
export function reportStreamPacing(snapshot: StreamPacingSnapshot, nowMs = nowClock()): void {
  activePacing = {
    active: snapshot.active,
    visualRate: Math.max(0, snapshot.visualRate),
    backlogWeight: Math.max(0, snapshot.backlogWeight),
    updatedAtMs: snapshot.active ? nowMs : -Infinity,
  };
}

/** Reset streaming pacing signal (used on turn completion / unmount / tests). */
export function resetStreamPacing(): void {
  activePacing = {
    active: false,
    visualRate: 0,
    backlogWeight: 0,
    updatedAtMs: -Infinity,
  };
}

/** Read current live streaming pacing, expiring automatically after 400ms of silence. */
export function readStreamPacing(nowMs = nowClock()): StreamPacingSnapshot {
  if (!activePacing.active || nowMs - activePacing.updatedAtMs > STREAM_PACING_TTL_MS) {
    return { active: false, visualRate: 0, backlogWeight: 0 };
  }
  return {
    active: true,
    visualRate: activePacing.visualRate,
    backlogWeight: activePacing.backlogWeight,
  };
}

// ---------------------------------------------------------------------------
// 2nd-order critically damped adaptive scroll-follow spring
// ---------------------------------------------------------------------------

export interface FollowSpringState {
  readonly top: number;
  /** Current scroll velocity in px/s (continuous across consecutive line wraps). */
  readonly velocity: number;
}

export interface FollowSpringStepOptions {
  readonly viewportHeight?: number;
  readonly pacing?: StreamPacingSnapshot;
}

export interface FollowSpringParams {
  /** Natural angular frequency ω (rad/s): lower = softer/slower glide, higher = tighter catch-up. */
  readonly omega: number;
  /** Soft upper scroll speed (px/s): comfortable ceiling during prose, elastically lifts on huge dumps. */
  readonly maxSpeedPxPerSec: number;
  /** Gentle tail landing speed floor (px/s) to finish the final few pixels without a Zeno crawl. */
  readonly minTailSpeedPxPerSec: number;
}

export interface FollowSpringStepResult {
  readonly top: number;
  readonly velocity: number;
  readonly settled: boolean;
}

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/**
 * Computes adaptive spring stiffness (`omega`) and soft velocity ceiling from
 * live drip telemetry + pending scroll distance:
 * - Slow streaming (~20–35 Chinese chars/s): gentle teleprompter spring (ω ≈ 11–13, cap ~420 px/s)
 * - Normal streaming (~60–110 Chinese chars/s): fluid continuous glide (ω ≈ 16–20, cap ~680 px/s)
 * - Fast bursts / heavy backlog: tighter spring (ω ≈ 23–26, cap ~920 px/s)
 * - Massive > 0.85 viewport jumps: elastic catch-up ceiling lifts proportionally so we never fall behind
 * - Settled / non-streaming UI expansions (cards/previews): crisp ω = 56 settle (~100ms) so clicks never fight scroll
 */
export function computeAdaptiveScrollParams(
  remainingPx: number,
  viewportHeightPx: number,
  pacing: StreamPacingSnapshot,
): FollowSpringParams {
  const vh = Math.max(240, viewportHeightPx || 600);
  const absRem = Math.abs(remainingPx);

  if (!pacing.active) {
    // Non-streaming expansion (e.g. settled tool card / preview iframe mounting):
    // crisp critically damped spring (~100ms settle) so post-turn clicks never fight scroll tails.
    const elasticCap = Math.max(3600, vh * 6);
    return {
      omega: 56,
      maxSpeedPxPerSec: elasticCap,
      minTailSpeedPxPerSec: 240,
    };
  }

  // Blend incoming drip visualRate (50..420 visual units/s) & backlog pressure (0..180 units)
  const rateFactor = clamp01((pacing.visualRate - 50) / 370);
  const backlogFactor = clamp01(pacing.backlogWeight / 180);
  const intensity = Math.max(rateFactor, backlogFactor * 0.85);

  // ω: 11.5 rad/s (slow, ~330ms silky glide like OpenCode's ROW_GROWTH=0.32s) -> 24 rad/s (fast, ~160ms)
  const omega = 11.5 + intensity * 12.5;
  // Comfort velocity cap: 420 px/s (slow reading) -> 920 px/s (fast streaming)
  const comfortCap = 420 + intensity * 500;
  // Elastic anti-lag zone: once backlog exceeds 0.85 screens, lift ceiling proportionally
  const elasticThreshold = vh * 0.85;
  const maxSpeedPxPerSec =
    absRem > elasticThreshold
      ? comfortCap + (absRem - elasticThreshold) * 6
      : comfortCap;
  // Tail landing speed scales gently with reading pace (60 px/s slow -> 150 px/s fast)
  const minTailSpeedPxPerSec = 60 + intensity * 90;

  return { omega, maxSpeedPxPerSec, minTailSpeedPxPerSec };
}

/**
 * Analytical closed-form 2nd-order critically damped spring step (`bounce = 0`):
 * - Strictly refresh-rate-independent across 60Hz / 120Hz / 144Hz / 240Hz.
 * - Starts smoothly from `velocity = 0` (C¹ continuous, zero infinite-jerk launch).
 * - Inherits momentum `velocity` across consecutive line wraps so multi-line
 *   streaming fuses into one unbroken upward glide.
 * - Enforces a soft adaptive velocity ceiling so large bursts stay readable without falling behind.
 */
export function stepFollowSpring(
  state: FollowSpringState,
  targetTop: number,
  elapsedMs: number,
  options: FollowSpringStepOptions = {},
): FollowSpringStepResult {
  const remaining = targetTop - state.top;
  if (Math.abs(remaining) <= FOLLOW_SNAP_PX) {
    return { top: targetTop, velocity: 0, settled: true };
  }
  const dtSec = Math.max(0, elapsedMs) / 1000;
  if (dtSec === 0) {
    return { top: state.top, velocity: state.velocity, settled: false };
  }

  const pacing = options.pacing ?? readStreamPacing();
  const { omega, maxSpeedPxPerSec, minTailSpeedPxPerSec } = computeAdaptiveScrollParams(
    remaining,
    options.viewportHeight ?? 600,
    pacing,
  );

  const dir = Math.sign(remaining);
  // Clamp inherited velocity to same direction & <= ω*|remaining| to guarantee zero overshoot.
  const sameDirVel = state.velocity * dir > 0 ? Math.abs(state.velocity) : 0;
  const clampedStartVel = dir * Math.min(sameDirVel, maxSpeedPxPerSec, omega * Math.abs(remaining));

  // Analytical solution of d'' + 2ω d' + ω² d = 0 where d = top - targetTop
  const d0 = state.top - targetTop;
  const exp = Math.exp(-omega * dtSec);
  const c2 = clampedStartVel + omega * d0;
  let nextTop = targetTop + (d0 + c2 * dtSec) * exp;
  let nextVel = (clampedStartVel - omega * c2 * dtSec) * exp;

  // Enforce soft velocity ceiling on both frame displacement and end-of-frame velocity
  const maxStep = maxSpeedPxPerSec * dtSec;
  const stepDelta = nextTop - state.top;
  if (Math.abs(stepDelta) > maxStep) {
    nextTop = state.top + dir * maxStep;
    nextVel = dir * maxSpeedPxPerSec;
  } else if (Math.abs(nextVel) > maxSpeedPxPerSec) {
    nextVel = dir * maxSpeedPxPerSec;
  }

  // Gentle tail landing floor (only when close to target and slowing down) to eliminate Zeno crawl
  const postRemaining = targetTop - nextTop;
  if (Math.abs(postRemaining) <= 10 && Math.abs(nextVel) < minTailSpeedPxPerSec) {
    const minStep = Math.min(Math.abs(remaining), minTailSpeedPxPerSec * dtSec);
    if (Math.abs(nextTop - state.top) < minStep) {
      nextTop = state.top + dir * minStep;
      nextVel = dir * minTailSpeedPxPerSec;
    }
  }

  // Never overshoot targetTop
  if ((targetTop - nextTop) * dir <= FOLLOW_SNAP_PX) {
    return { top: targetTop, velocity: 0, settled: true };
  }

  return { top: nextTop, velocity: nextVel, settled: false };
}

/**
 * Legacy 1st-order exponential helper (kept exported for direct math tests).
 */
export function getNextFollowScrollTop(
  scrollTop: number,
  maxScrollTop: number,
  elapsedMs: number,
): number {
  const remaining = maxScrollTop - scrollTop;
  if (Math.abs(remaining) <= FOLLOW_SNAP_PX) return maxScrollTop;
  const dtMs = Math.max(0, elapsedMs);
  const expDelta = remaining * (1 - Math.exp(-dtMs / FOLLOW_TIME_CONSTANT_MS));
  const minDelta =
    Math.sign(remaining) * Math.min(Math.abs(remaining), (dtMs / 1000) * FOLLOW_MIN_SPEED_PX_PER_SEC);
  const delta = Math.abs(expDelta) >= Math.abs(minDelta) ? expDelta : minDelta;
  const next = scrollTop + delta;
  return Math.abs(maxScrollTop - next) <= FOLLOW_SNAP_PX ? maxScrollTop : next;
}

/**
 * Compute scrollTop delta needed to keep a visible anchor element stationary
 * when earlier history messages are prepended above the viewport.
 */
export function computeAnchorScrollDelta(
  anchorBeforeTop: number,
  anchorAfterTop: number,
): number {
  return anchorAfterTop - anchorBeforeTop;
}

/** Only geometry and IDs go into the session store, never transcript text or DOM nodes. */
export interface ReadingAnchor {
  messageId: string;
  offset: number;
  block?: { index: number; tag: string; offset: number; scope?: "body" | "message" };
  entryId?: number;
}

const messageSelector = '[data-slot="message"][data-message-id]';
const messageBodySelector = '[data-slot="message-body"]';
const blockSelector = "p, li, pre, h1, h2, h3, h4, h5, h6, tr, blockquote";

function findVisibleBlock(
  root: Element,
  bounds: DOMRect,
  scope: "body" | "message",
): ReadingAnchor["block"] | undefined {
  const blocks = root.querySelectorAll(blockSelector);
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    const rect = block.getBoundingClientRect();
    if (!rect.height || rect.bottom <= bounds.top) continue;
    if (rect.top < bounds.bottom) {
      return { index, tag: block.tagName, offset: rect.top - bounds.top, scope };
    }
    break;
  }
  return undefined;
}

export function captureReadingAnchor(viewport: HTMLElement, content: HTMLElement): ReadingAnchor | undefined {
  const bounds = viewport.getBoundingClientRect();
  for (const message of content.querySelectorAll<HTMLElement>(messageSelector)) {
    const box = message.getBoundingClientRect();
    if (!box.height || box.bottom <= bounds.top) continue;
    if (box.top >= bounds.bottom) break;
    const anchor: ReadingAnchor = { messageId: message.dataset.messageId!, offset: box.top - bounds.top };
    // A single reply can span many screens. Prefer a paragraph when reflow
    // above the reader (e.g. a different panel width or collapsed tools) changes its offset.
    if (box.top < bounds.top) {
      const body = message.querySelector(messageBodySelector);
      const bodyRect = body?.getBoundingClientRect();
      const bodyBlock =
        body && bodyRect && bodyRect.height > 0 && bodyRect.bottom > bounds.top && bodyRect.top < bounds.bottom
          ? findVisibleBlock(body, bounds, "body")
          : undefined;
      anchor.block = bodyBlock ?? findVisibleBlock(message, bounds, "message");
    }
    return anchor;
  }
}

export function readingAnchorTop(viewport: HTMLElement, content: HTMLElement, anchor: ReadingAnchor) {
  const message = Array.from(content.querySelectorAll<HTMLElement>(messageSelector))
    .find((el) => el.dataset.messageId === anchor.messageId);
  if (!message) return null;
  const root = anchor.block?.scope === "body" ? message.querySelector(messageBodySelector) : message;
  const block = anchor.block && root ? root.querySelectorAll(blockSelector)[anchor.block.index] : undefined;
  const useBlock = block && block.tagName === anchor.block?.tag && block.getBoundingClientRect().height > 0;
  const node = useBlock ? block : message;
  const offset = useBlock ? anchor.block!.offset : anchor.offset;
  return viewport.scrollTop + computeAnchorScrollDelta(
    viewport.getBoundingClientRect().top + offset,
    node.getBoundingClientRect().top,
  );
}
