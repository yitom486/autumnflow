/**
 * Refresh-rate-independent scroll-follow math and prepend anchor delta helpers.
 */

export const FOLLOW_TIME_CONSTANT_MS = 34;
export const FOLLOW_SNAP_PX = 0.75;

/**
 * Approach `maxScrollTop` exponentially (`1 - exp(-dt / 34ms)`) so 60Hz, 120Hz,
 * and 240Hz monitors glide smoothly at identical physical velocity when a large
 * code block, table, or diagram expands during streaming.
 */
export function getNextFollowScrollTop(
  scrollTop: number,
  maxScrollTop: number,
  elapsedMs: number,
): number {
  const remaining = maxScrollTop - scrollTop;
  if (Math.abs(remaining) <= FOLLOW_SNAP_PX) return maxScrollTop;
  const step = 1 - Math.exp(-Math.max(0, elapsedMs) / FOLLOW_TIME_CONSTANT_MS);
  const next = scrollTop + remaining * step;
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
