import { appendText, type Draft } from "@earendil-works/chord/delta";
import type { LiveTurnState } from "../../shared/durable-types";

export type MessageSegmentPhase = "commentary" | "final_answer";

export interface SettledTextPartition {
  text: string;
  progressText: string | null;
}

export function parseMessageSegmentPhase(raw: unknown): MessageSegmentPhase | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "commentary") return "commentary";
  if (normalized === "final_answer" || normalized === "final") return "final_answer";
  return null;
}

interface TextSegment {
  /** Transport-level item id when provided (e.g. Codex `agent_message_item`). */
  messageId: string | null;
  /** Upstream semantic phase when provided (e.g. Codex `commentary` vs `final_answer`). */
  messagePhase: MessageSegmentPhase | null;
  /** True when a non-generative tool call occurred after this segment already had text. */
  followedByToolCall: boolean;
  /** True when this segment holds an inline generative UI tool placeholder. */
  isGenerativePlaceholder: boolean;
  text: string;
  /** True once this segment should no longer receive anonymous/subsequent text. */
  sealed: boolean;
  /** True once `agent_message_item (completed)` permanently finalized this `messageId`. */
  completed: boolean;
}

function segmentSeparator(hasPriorText: boolean, tailChars: string): string {
  if (!hasPriorText) return "";
  if (tailChars.endsWith("\n\n")) return "";
  if (tailChars.endsWith("\n")) return "\n";
  return "\n\n";
}

function joinTextSegments(base: string, addition: string): string {
  if (!base) return addition;
  if (!addition) return base;
  const sep = segmentSeparator(true, base);
  return sep ? `${base}${sep}${addition}` : `${base}${addition}`;
}

export function writeLiveText(live: LiveTurnState, nextText: string): boolean {
  if (nextText === live.text) return false;
  if (nextText.startsWith(live.text) && nextText.length > live.text.length) {
    appendText(live as Draft<LiveTurnState>, "text", nextText.slice(live.text.length));
    return true;
  }
  live.text = nextText;
  return nextText.length > 0;
}

/**
 * Ordered, `messageId`-indexed segment buffer for a single streaming turn.
 *
 * Indexing by `messageId` guarantees idempotency even if `tool_call` seals an
 * item early before `agent_message_item (completed)` arrives, or if the
 * transport replays a duplicate `completed` / late `chunk` for an already
 * completed item, while keeping the common streaming tail path O(delta).
 */
export class TurnTextSegmentBuffer {
  private readonly segments: TextSegment[] = [];
  private activeSegmentIndex: number | null = null;
  private readonly segmentIndexByMessageId = new Map<string, number>();
  /** True when an anonymous segment was paused by thought and should break before next text. */
  private sealBeforeNextText = false;
  /** True when a non-tail edit or retry rollback requires full `composeText()` rewrite on next flush. */
  private textFullRecompose = false;
  /** Buffered tail-only text delta for O(delta) `appendText` commits on the hot streaming path. */
  private pendingTextAppend = "";
  /** Mirrors whether composed text across `segments` is non-empty (valid when `!textFullRecompose`). */
  private composedHasText = false;
  /** Last 2 characters of composed text for exact segment separator calculation. */
  private composedTailChars = "";

  composeText(): string {
    let out = "";
    for (const seg of this.segments) {
      if (seg.text.length > 0) {
        out = joinTextSegments(out, seg.text);
      }
    }
    return out;
  }

  sealActiveSegment(): void {
    if (this.activeSegmentIndex !== null) {
      const seg = this.segments[this.activeSegmentIndex];
      if (seg) seg.sealed = true;
      this.activeSegmentIndex = null;
    }
    this.sealBeforeNextText = false;
  }

  sealActiveSegmentIfNonEmpty(): void {
    const activeSeg =
      this.activeSegmentIndex !== null ? this.segments[this.activeSegmentIndex] : undefined;
    if (activeSeg && activeSeg.text.length > 0) {
      this.sealActiveSegment();
    }
  }

  /**
   * Mark that a regular (non-generative) tool call started: seal the active
   * non-empty segment and flag all prior non-empty text segments as pre-tool
   * narration so settlement can fold them into `progressText`.
   */
  markNonGenerativeToolCall(): void {
    this.sealActiveSegmentIfNonEmpty();
    for (const seg of this.segments) {
      if (!seg.isGenerativePlaceholder && seg.text.trim().length > 0) {
        seg.followedByToolCall = true;
      }
    }
  }

  /**
   * Partition a completed turn's accumulated segments into:
   * - `progressText`: leading intermediate commentary / pre-tool narration
   * - `text`: final user-facing conclusion (plus any inline generative UI cards)
   *
   * Single-segment answers, pure-text turns without commentary/tools, and turns
   * that stopped before producing any final conclusion stay intact in `text`.
   */
  partitionForSettlement(): SettledTextPartition {
    const nonEmpty = this.segments.filter((seg) => seg.text.trim().length > 0);
    if (nonEmpty.length <= 1) {
      return { text: this.composeText(), progressText: null };
    }

    // Never push an inline generative UI placeholder (or text after it) into
    // `progressText`, because `AssistantMessageBody` mounts inline cards from `text`.
    const firstGenIdx = nonEmpty.findIndex((seg) => seg.isGenerativePlaceholder);
    const maxPrefixEnd = firstGenIdx >= 0 ? firstGenIdx : nonEmpty.length;

    const isIntermediate = (seg: TextSegment): boolean => {
      if (seg.isGenerativePlaceholder) return false;
      if (seg.messagePhase === "commentary") return true;
      if (seg.messagePhase === "final_answer") return false;
      return seg.followedByToolCall;
    };

    let splitIdx = 0;
    while (splitIdx < maxPrefixEnd && isIntermediate(nonEmpty[splitIdx]!)) {
      splitIdx += 1;
    }

    if (splitIdx === 0 || splitIdx >= nonEmpty.length) {
      // If upstream tagged every segment as `commentary` (or omitted `final_answer`)
      // yet the final segment occurred after all tool calls, keep that last segment
      // as the visible conclusion and fold only the preceding commentary.
      if (
        splitIdx >= nonEmpty.length &&
        firstGenIdx === -1 &&
        nonEmpty.length >= 2 &&
        !nonEmpty[nonEmpty.length - 1]!.followedByToolCall
      ) {
        splitIdx = nonEmpty.length - 1;
      } else {
        return { text: this.composeText(), progressText: null };
      }
    }

    let progressOut = "";
    for (let i = 0; i < splitIdx; i++) {
      progressOut = joinTextSegments(progressOut, nonEmpty[i]!.text);
    }
    let textOut = "";
    for (let i = splitIdx; i < nonEmpty.length; i++) {
      textOut = joinTextSegments(textOut, nonEmpty[i]!.text);
    }

    if (!textOut.trim()) {
      return { text: this.composeText(), progressText: null };
    }
    return {
      text: textOut,
      progressText: progressOut.trim().length > 0 ? progressOut : null,
    };
  }

  markThoughtPause(): void {
    const activeSeg =
      this.activeSegmentIndex !== null ? this.segments[this.activeSegmentIndex] : undefined;
    if (activeSeg && activeSeg.text.length > 0 && activeSeg.messageId === null) {
      this.sealBeforeNextText = true;
    }
  }

  private syncComposedTail(composed: string): void {
    this.composedHasText = composed.length > 0;
    this.composedTailChars = composed.slice(-2);
  }

  private markFullTextRecompose(): void {
    this.textFullRecompose = true;
    this.pendingTextAppend = "";
  }

  private recordTailAppend(delta: string, startedNewSegment: boolean): void {
    if (!delta || this.textFullRecompose) return;
    const sep = startedNewSegment
      ? segmentSeparator(this.composedHasText, this.composedTailChars)
      : "";
    const chunk = sep ? `${sep}${delta}` : delta;
    this.pendingTextAppend += chunk;
    this.composedHasText = true;
    this.composedTailChars =
      chunk.length >= 2 ? chunk.slice(-2) : `${this.composedTailChars}${chunk}`.slice(-2);
  }

  writeFullComposedText(live: LiveTurnState): boolean {
    const composed = this.composeText();
    this.textFullRecompose = false;
    this.pendingTextAppend = "";
    this.syncComposedTail(composed);
    return writeLiveText(live, composed);
  }

  resetPendingMessage(): void {
    if (this.activeSegmentIndex !== null) {
      const idx = this.activeSegmentIndex;
      const seg = this.segments[idx];
      if (seg && !seg.sealed && !seg.completed) {
        if (seg.messageId !== null) {
          this.segmentIndexByMessageId.delete(seg.messageId);
        }
        if (idx === this.segments.length - 1) {
          this.segments.pop();
        } else {
          seg.text = "";
          seg.sealed = true;
        }
      }
      this.activeSegmentIndex = null;
    }
    this.sealBeforeNextText = false;
    this.markFullTextRecompose();
  }

  appendGenerativePlaceholderSegment(toolCallId: string): void {
    const token = `::acp-tool[${toolCallId}]::`;
    const legacy = `<!--acp-tool:${toolCallId}-->`;
    const current = this.composeText();
    if (current.includes(token) || current.includes(legacy)) return;
    this.sealActiveSegment();
    this.segments.push({
      messageId: null,
      messagePhase: null,
      followedByToolCall: false,
      isGenerativePlaceholder: true,
      text: token,
      sealed: true,
      completed: true,
    });
    this.markFullTextRecompose();
  }

  handleMessageItemStarted(msgId: string, messagePhase: MessageSegmentPhase | null = null): void {
    const existingIdx = this.segmentIndexByMessageId.get(msgId);
    if (existingIdx !== undefined) {
      const existing = this.segments[existingIdx];
      if (existing) {
        if (messagePhase) existing.messagePhase = messagePhase;
        if (!existing.completed && !existing.sealed) {
          this.activeSegmentIndex = existingIdx;
          this.sealBeforeNextText = false;
        }
      }
      return;
    }
    this.sealActiveSegment();
    const nextIdx = this.segments.length;
    this.segments.push({
      messageId: msgId,
      messagePhase,
      followedByToolCall: false,
      isGenerativePlaceholder: false,
      text: "",
      sealed: false,
      completed: false,
    });
    this.segmentIndexByMessageId.set(msgId, nextIdx);
    this.activeSegmentIndex = nextIdx;
    this.sealBeforeNextText = false;
  }

  handleMessageItemCompleted(
    msgId: string,
    finalText: string | null,
    messagePhase: MessageSegmentPhase | null = null,
  ): { acceptedFinalText: boolean; needsFlush: boolean } {
    let acceptedFinalText = false;
    const existingIdx = this.segmentIndexByMessageId.get(msgId);
    if (existingIdx !== undefined) {
      const seg = this.segments[existingIdx];
      if (messagePhase) seg.messagePhase = messagePhase;
      if (seg.completed) {
        return { acceptedFinalText: false, needsFlush: false };
      }
      if (finalText !== null) {
        if (seg.text !== finalText) {
          seg.text = finalText;
          this.markFullTextRecompose();
        }
        acceptedFinalText = true;
      }
      seg.sealed = true;
      seg.completed = true;
      if (this.activeSegmentIndex === existingIdx) {
        this.activeSegmentIndex = null;
      }
      this.sealBeforeNextText = false;
    } else {
      this.sealActiveSegment();
      const nextIdx = this.segments.length;
      this.segments.push({
        messageId: msgId,
        messagePhase,
        followedByToolCall: false,
        isGenerativePlaceholder: false,
        text: finalText ?? "",
        sealed: true,
        completed: true,
      });
      this.segmentIndexByMessageId.set(msgId, nextIdx);
      if (finalText !== null) {
        this.recordTailAppend(finalText, true);
        acceptedFinalText = true;
      }
    }
    return {
      acceptedFinalText,
      needsFlush: this.textFullRecompose || this.pendingTextAppend.length > 0,
    };
  }

  handleMessageChunk(text: string, chunkMessageId: string | null): boolean {
    if (chunkMessageId) {
      const existingIdx = this.segmentIndexByMessageId.get(chunkMessageId);
      if (existingIdx !== undefined) {
        const seg = this.segments[existingIdx];
        if (seg.completed) {
          return false;
        }
        const wasEmpty = seg.text.length === 0;
        seg.text += text;
        this.sealBeforeNextText = false;
        if (existingIdx === this.segments.length - 1) {
          this.recordTailAppend(text, wasEmpty);
        } else {
          this.markFullTextRecompose();
        }
        return true;
      }
      this.sealActiveSegment();
      const nextIdx = this.segments.length;
      this.segments.push({
        messageId: chunkMessageId,
        messagePhase: null,
        followedByToolCall: false,
        isGenerativePlaceholder: false,
        text,
        sealed: false,
        completed: false,
      });
      this.segmentIndexByMessageId.set(chunkMessageId, nextIdx);
      this.activeSegmentIndex = nextIdx;
      this.sealBeforeNextText = false;
      this.recordTailAppend(text, true);
      return true;
    }

    if (this.sealBeforeNextText) {
      this.sealActiveSegment();
    }
    const activeIdx = this.activeSegmentIndex;
    const active = activeIdx !== null ? this.segments[activeIdx] : undefined;
    if (active && !active.sealed && !active.completed && active.messageId === null) {
      const wasEmpty = active.text.length === 0;
      active.text += text;
      if (activeIdx === this.segments.length - 1) {
        this.recordTailAppend(text, wasEmpty);
      } else {
        this.markFullTextRecompose();
      }
    } else {
      this.sealActiveSegment();
      const nextIdx = this.segments.length;
      this.segments.push({
        messageId: null,
        messagePhase: null,
        followedByToolCall: false,
        isGenerativePlaceholder: false,
        text,
        sealed: false,
        completed: false,
      });
      this.activeSegmentIndex = nextIdx;
      this.recordTailAppend(text, true);
    }
    this.sealBeforeNextText = false;
    return true;
  }

  takeFlushPayload(): { fullRecompose: boolean; composedText: string | null; appendDelta: string } {
    const fullRecompose = this.textFullRecompose;
    const composedText = fullRecompose ? this.composeText() : null;
    const appendDelta = fullRecompose ? "" : this.pendingTextAppend;
    if (fullRecompose && composedText !== null) {
      this.textFullRecompose = false;
      this.syncComposedTail(composedText);
    }
    this.pendingTextAppend = "";
    return { fullRecompose, composedText, appendDelta };
  }
}
