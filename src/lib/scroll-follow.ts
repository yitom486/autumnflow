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

/** Only geometry and IDs go into the session store, never transcript text or DOM nodes. */
export interface ReadingAnchor {
  messageId: string;
  offset: number;
  block?: { index: number; tag: string; offset: number };
  entryId?: number;
}

const messageSelector = '[data-slot="message"][data-message-id]';
const blockSelector = "p, li, pre, h1, h2, h3, h4, h5, h6, tr, blockquote";

export function captureReadingAnchor(viewport: HTMLElement, content: HTMLElement): ReadingAnchor | undefined {
  const bounds = viewport.getBoundingClientRect();
  for (const message of content.querySelectorAll<HTMLElement>(messageSelector)) {
    const box = message.getBoundingClientRect();
    if (!box.height || box.bottom <= bounds.top) continue;
    if (box.top >= bounds.bottom) break;
    const anchor: ReadingAnchor = { messageId: message.dataset.messageId!, offset: box.top - bounds.top };
    // A single reply can span many screens. Prefer a paragraph when reflow
    // above the reader (e.g. a different panel width) changes its offset.
    if (box.top < bounds.top) {
      const blocks = message.querySelectorAll(blockSelector);
      for (let index = 0; index < blocks.length; index++) {
        const block = blocks[index];
        const rect = block.getBoundingClientRect();
        if (!rect.height || rect.bottom <= bounds.top) continue;
        if (rect.top < bounds.bottom) {
          anchor.block = { index, tag: block.tagName, offset: rect.top - bounds.top };
        }
        break;
      }
    }
    return anchor;
  }
}

export function readingAnchorTop(viewport: HTMLElement, content: HTMLElement, anchor: ReadingAnchor) {
  const message = Array.from(content.querySelectorAll<HTMLElement>(messageSelector))
    .find((el) => el.dataset.messageId === anchor.messageId);
  if (!message) return null;
  const block = anchor.block && message.querySelectorAll(blockSelector)[anchor.block.index];
  const useBlock = block && block.tagName === anchor.block?.tag && block.getBoundingClientRect().height > 0;
  const node = useBlock ? block : message;
  const offset = useBlock ? anchor.block!.offset : anchor.offset;
  return viewport.scrollTop + computeAnchorScrollDelta(
    viewport.getBoundingClientRect().top + offset,
    node.getBoundingClientRect().top,
  );
}
