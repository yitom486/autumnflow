/**
 * Refresh-rate-independent scroll-follow math and prepend anchor delta helpers.
 */

export const FOLLOW_TIME_CONSTANT_MS = 48;
export const FOLLOW_SNAP_PX = 0.75;
/** Minimum physical glide speed (px/s) on the asymptotic tail to prevent multi-hundred-ms 1px Zeno crawls. */
const FOLLOW_MIN_SPEED_PX_PER_SEC = 180;

/**
 * Approach `maxScrollTop` exponentially (`1 - exp(-dt / 48ms)`) with a
 * refresh-rate-independent minimum tail glide speed so 60Hz, 120Hz, and 240Hz
 * monitors glide smoothly on every line wrap and block expansion without
 * lingering in a 1px/frame Zeno crawl.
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
  const minDelta = Math.sign(remaining) * Math.min(Math.abs(remaining), (dtMs / 1000) * FOLLOW_MIN_SPEED_PX_PER_SEC);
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
