/**
 * Single authoritative ACP / native-dialect event projector into Durable state.
 *
 * Replaces the three drifting reducers that previously lived in `useChatSend`,
 * `useTurnRecovery`, and `universal-api.ts`.
 *
 * Architecture:
 * - High-frequency token/thought/tool-output deltas buffer in memory and flush
 *   via `@earendil-works/chord/output`'s `Progress` (adaptive pacing, 50ms min)
 *   into `LiveTurnDoc` using pi-durable's `deferred` group-commit persistence.
 * - Structural events (tool created/terminal, plan, artifacts, usage, notices,
 *   thread goal, plan proposed, subagent status, config/mode/title updates)
 *   flush pending text first and commit immediately.
 * - Streaming tool outputs run through `ToolOutputSpool` (`OutputBuffer`) so
 *   `LiveTurnDoc` stays bounded while full logs spill to disk.
 */
import type { AcpSessionEvent } from "@yitom/acp-client";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { appendText, type Draft } from "@earendil-works/chord/delta";
import { Progress } from "@earendil-works/chord/output";
import { applyArtifactUpdate, type SessionArtifact } from "../../shared/acp-session-state";
import {
  extractModeFromConfigOptions,
  isTerminalToolStatus,
  mapRawToolStatus,
  mergeDurableUsage,
  syncMetaModeId,
  toStrictJson,
  type DurableImage,
  type DurablePlanEntry,
  type DurableRetryNotice,
  type DurableToolCall,
  type DurableToolLocation,
  type DurableTurnSpend,
  type DurableUsage,
  type JsonValue,
  type LiveTurnState,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "./kernel";
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES } from "./output-spool";
import type { TurnTelemetryEvent } from "../observability";

const MAX_TOOL_INPUT_BYTES = 16 * 1024;
const MAX_TOOL_INPUT_FIELD_CHARS = 4 * 1024;
const MAX_TOOL_ERROR_BYTES = 16 * 1024;
const MAX_TOOL_CONTENT_TEXT_CHARS = 16 * 1024;
const MAX_TOOL_DIFF_TEXT_CHARS = 32 * 1024;
/** Dynamic backpressure pacing: 0ms artificial floor; coalesces bursts only while a commit is in flight. */
const DEFAULT_PROJECTOR_COMMIT_INTERVAL_MS = 0;

const GENERATIVE_TOOL_NAMES = new Set([
  "present_gen_ui",
  "patch_gen_ui",
  "show_interactive_card",
  "render_editorial_diagram",
  "render_react_sandbox",
  "prompt_form",
]);

function isGenerativeToolName(name?: string | null, title?: string | null): boolean {
  const check = (value?: string | null) => {
    if (!value) return false;
    const bare = value
      .trim()
      .toLowerCase()
      .replace(/^(?:mcp__)?studio[-_]ui(?:__|[:_./])/i, "");
    return GENERATIVE_TOOL_NAMES.has(bare);
  };
  return check(name) || check(title);
}

function hasCodemodePresentations(rawOutput: unknown): boolean {
  const rec = asRecord(rawOutput);
  if (!rec) return false;
  const structured = asRecord(rec.structuredContent) ?? rec;
  return (
    structured.kind === "codemode-result" &&
    Array.isArray(structured.presentations) &&
    structured.presentations.length > 0
  );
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

function formatRetryStatusHint(
  message: string,
  attempt: number | null,
  maxAttempts: number | null,
): string {
  if (attempt !== null && maxAttempts !== null && /reconnect/i.test(message)) {
    return `正在重新连接 ${attempt}/${maxAttempts}`;
  }
  return message.slice(0, 80);
}

function writeLiveText(live: LiveTurnState, nextText: string): boolean {
  if (nextText === live.text) return false;
  if (nextText.startsWith(live.text) && nextText.length > live.text.length) {
    appendText(live as Draft<LiveTurnState>, "text", nextText.slice(live.text.length));
    return true;
  }
  live.text = nextText;
  return nextText.length > 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function extractTextFromContent(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = asRecord(value);
  if (rec) {
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractTextFromContent(rec.content);
  }
  if (Array.isArray(value)) {
    return value.map(extractTextFromContent).filter(Boolean).join("");
  }
  return "";
}

function extractImagesFromContent(value: unknown): DurableImage[] {
  const out: DurableImage[] = [];
  const visit = (item: unknown) => {
    if (!item) return;
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    const rec = asRecord(item);
    if (!rec) return;
    if (rec.type === "image" && typeof rec.data === "string" && rec.data.length > 0) {
      const mime = typeof rec.mimeType === "string" && rec.mimeType ? rec.mimeType : "image/png";
      out.push({
        src: rec.data.startsWith("data:") ? rec.data : `data:${mime};base64,${rec.data}`,
        mimeType: mime,
        name: typeof rec.name === "string" ? rec.name : null,
      });
    }
  };
  visit(value);
  return out;
}

function parseLocations(raw: unknown): DurableToolLocation[] {
  if (!Array.isArray(raw)) return [];
  const out: DurableToolLocation[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec && typeof rec.path === "string" && rec.path) {
      out.push({
        path: rec.path,
        line: typeof rec.line === "number" && Number.isFinite(rec.line) ? rec.line : null,
      });
    }
  }
  return out;
}

function parsePlanEntries(raw: unknown): DurablePlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DurablePlanEntry[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.content !== "string") continue;
    out.push({
      content: rec.content,
      priority: typeof rec.priority === "string" ? rec.priority : null,
      status: typeof rec.status === "string" ? rec.status : null,
    });
  }
  return out;
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keepHead = Math.floor(maxChars * 0.6);
  const keepTail = Math.max(0, maxChars - keepHead);
  const omitted = text.length - keepHead - keepTail;
  return `${text.slice(0, keepHead)}\n…[已省略 ${omitted.toLocaleString()} 字符]…\n${text.slice(text.length - keepTail)}`;
}

function boundJsonField(value: JsonValue, maxFieldChars: number, depth = 0): JsonValue {
  if (typeof value === "string") {
    return truncateHeadTail(value, maxFieldChars);
  }
  if (depth >= 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const capped = value.length > 60 ? value.slice(0, 60) : value;
    return capped.map((item) => boundJsonField(item, maxFieldChars, depth + 1));
  }
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value)) {
    // Codex mirrors full command stdout/aggregatedOutput inside rawInput; strip giant
    // duplicated output echoes from input while keeping command/cwd/path intact.
    if (
      (k === "aggregatedOutput" || k === "stdout" || k === "stderr" || k === "output") &&
      typeof v === "string" &&
      v.length > 512
    ) {
      out[k] = `${v.slice(0, 256)}…[已省略 ${v.length - 256} 字符]`;
      continue;
    }
    out[k] = boundJsonField(v, maxFieldChars, depth + 1);
  }
  return out;
}

function boundToolInput(raw: unknown): JsonValue {
  const strict = toStrictJson(raw);
  const serialized = JSON.stringify(strict);
  if (serialized.length <= MAX_TOOL_INPUT_BYTES) return strict;
  const bounded = boundJsonField(strict, MAX_TOOL_INPUT_FIELD_CHARS);
  const boundedSerialized = JSON.stringify(bounded);
  if (boundedSerialized.length <= MAX_TOOL_INPUT_BYTES) return bounded;
  return truncateHeadTail(boundedSerialized, MAX_TOOL_INPUT_BYTES);
}

function boundToolError(raw: unknown): JsonValue {
  const strict = toStrictJson(raw);
  const serialized = JSON.stringify(strict);
  if (serialized.length <= MAX_TOOL_ERROR_BYTES) return strict;
  if (typeof strict === "string") return truncateHeadTail(strict, MAX_TOOL_ERROR_BYTES);
  return truncateHeadTail(serialized, MAX_TOOL_ERROR_BYTES);
}

function boundToolContentBlocks(raw: unknown[]): JsonValue[] {
  return raw.map((item) => {
    const strict = toStrictJson(item);
    const rec = asRecord(strict);
    if (!rec) return strict;
    if (rec.type === "content") {
      const inner = asRecord(rec.content);
      if (inner && inner.type === "text" && typeof inner.text === "string" && inner.text.length > MAX_TOOL_CONTENT_TEXT_CHARS) {
        return {
          ...rec,
          content: {
            ...inner,
            text: truncateHeadTail(inner.text, MAX_TOOL_CONTENT_TEXT_CHARS),
          },
        };
      }
    }
    if (rec.type === "diff") {
      let changed = false;
      const next: Record<string, JsonValue> = { ...(rec as Record<string, JsonValue>) };
      if (typeof rec.oldText === "string" && rec.oldText.length > MAX_TOOL_DIFF_TEXT_CHARS) {
        next.oldText = truncateHeadTail(rec.oldText, MAX_TOOL_DIFF_TEXT_CHARS);
        changed = true;
      }
      if (typeof rec.newText === "string" && rec.newText.length > MAX_TOOL_DIFF_TEXT_CHARS) {
        next.newText = truncateHeadTail(rec.newText, MAX_TOOL_DIFF_TEXT_CHARS);
        changed = true;
      }
      if (changed) return next;
    }
    const serialized = JSON.stringify(strict);
    if (serialized.length > MAX_TOOL_CONTENT_TEXT_CHARS * 2) {
      return boundJsonField(strict, MAX_TOOL_CONTENT_TEXT_CHARS);
    }
    return strict;
  });
}

const OUTPUT_TEXT_KEYS = ["aggregatedOutput", "output", "stdout", "text", "result", "content"] as const;

export interface TurnProjectorOptions {
  kernel: AutumnFlowDurableKernel;
  conversationId: number;
  turnId: string;
  minCommitIntervalMs?: number;
  onError?: (err: unknown) => void;
  /** Optional diagnostic events. Telemetry never participates in turn state. */
  onTelemetryEvent?: (event: TurnTelemetryEvent) => void;
  context?: Context;
}

interface PendingToolDelta {
  text: string;
  overflow: DurableToolCall["outputOverflow"];
}

interface TextSegment {
  /** Transport-level item id when provided (e.g. Codex `agent_message_item`). */
  messageId: string | null;
  text: string;
  /** True once this segment should no longer receive anonymous/subsequent text. */
  sealed: boolean;
  /** True once `agent_message_item (completed)` permanently finalized this `messageId`. */
  completed: boolean;
}

/**
 * Stateful per-turn event projector that bridges live ACP + dialect events into
 * Durable `LiveTurnDoc` / `ConversationMetaDoc` / immutable notice entries.
 */
export class TurnEventProjector {
  private readonly kernel: AutumnFlowDurableKernel;
  private readonly conversationId: number;
  private readonly turnId: string;
  private readonly ctx: Context;
  private readonly progress: Progress;

  /**
   * Ordered, `messageId`-indexed segments for this turn.
   * Indexing by `messageId` guarantees idempotency even if `tool_call` seals an
   * item early before `agent_message_item (completed)` arrives, or if the
   * transport replays a duplicate `completed` / late `chunk` for an already
   * completed item.
   */
  private readonly segments: TextSegment[] = [];
  private activeSegmentIndex: number | null = null;
  private readonly segmentIndexByMessageId = new Map<string, number>();
  /** True when an anonymous segment was paused by thought and should break before next text. */
  private sealBeforeNextText = false;
  /** True when a non-tail edit or retry rollback requires full `composeText()` rewrite on next flush. */
  private textFullRecompose = false;
  /** Buffered tail-only text delta for O(delta) `appendText` commits on the hot streaming path. */
  private pendingTextAppend = "";
  /** Mirrors whether the composed text across `segments` is currently non-empty (valid when `!textFullRecompose`). */
  private composedHasText = false;
  /** Last 2 characters of composed text for exact segment separator calculation (valid when `!textFullRecompose`). */
  private composedTailChars = "";
  /** Active in-turn retry/reconnect notice (cleared once new output or tool activity arrives). */
  private activeRetryNotice: DurableRetryNotice | null = null;
  private retryNoticeDirty = false;
  private pendingThought = "";
  private thoughtStartedAt: number | null = null;
  private sawFirstText = false;
  private sawFirstThought = false;
  private readonly pendingToolOutput = new Map<string, PendingToolDelta>();
  private readonly lastToolStatus = new Map<string, DurableToolCall["status"]>();
  private disposed = false;
  private readonly onTelemetryEvent?: (event: TurnTelemetryEvent) => void;

  /** Tracks `toolCallId`s seen in this turn for deduplicating normalized + raw streams. */
  private readonly seenNoticeKeys = new Set<string>();
  private serializedOps: Promise<void> = Promise.resolve();

  private composeText(): string {
    let out = "";
    for (const seg of this.segments) {
      if (seg.text.length > 0) {
        out = joinTextSegments(out, seg.text);
      }
    }
    return out;
  }

  private sealActiveSegment(): void {
    if (this.activeSegmentIndex !== null) {
      const seg = this.segments[this.activeSegmentIndex];
      if (seg) seg.sealed = true;
      this.activeSegmentIndex = null;
    }
    this.sealBeforeNextText = false;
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

  private writeFullComposedText(live: LiveTurnState): boolean {
    const composed = this.composeText();
    this.textFullRecompose = false;
    this.pendingTextAppend = "";
    this.syncComposedTail(composed);
    return writeLiveText(live, composed);
  }

  private resetPendingMessage(): void {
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

  private appendGenerativePlaceholderSegment(toolCallId: string): void {
    const token = `::acp-tool[${toolCallId}]::`;
    const legacy = `<!--acp-tool:${toolCallId}-->`;
    const current = this.composeText();
    if (current.includes(token) || current.includes(legacy)) return;
    this.sealActiveSegment();
    this.segments.push({
      messageId: null,
      text: token,
      sealed: true,
      completed: true,
    });
    this.markFullTextRecompose();
  }

  constructor(options: TurnProjectorOptions) {
    this.kernel = options.kernel;
    this.conversationId = options.conversationId;
    this.turnId = options.turnId;
    this.ctx = options.context ?? BACKGROUND_CONTEXT;
    this.onTelemetryEvent = options.onTelemetryEvent;

    this.progress = new Progress(
      () => this.flushBufferedDeltas("deferred"),
      (err) => {
        options.onError?.(err);
      },
      // Dynamic backpressure pacing: 0ms artificial floor by default so chunks
      // flush as fast as the local commit completes, while bursts arriving
      // during an in-flight commit coalesce automatically.
      options.minCommitIntervalMs ?? DEFAULT_PROJECTOR_COMMIT_INTERVAL_MS,
    );
  }

  /**
   * Handle a structured, dialect-normalized `AcpSessionEvent` emitted by
   * `AcpClientEngine`'s `onSessionEvent` callback.
   *
   * Note: `message_delta` and `tool_call` carry fuller fidelity on the raw
   * `onSessionUpdate` stream (already normalized by `dialect.normalizeToolCallUpdate`),
   * so here we focus on dialect-extracted first-class domain events:
   * `provider_notice`, `context_usage`, `plan_proposed`, `thread_goal`,
   * `subagent_update`, `config_options`.
   */
  handleSessionEvent(event: AcpSessionEvent): void {
    if (this.disposed) return;

    switch (event.type) {
      case "provider_notice": {
        if (event.kind === "retry") {
          const rawEvent = asRecord((event as { raw?: unknown }).raw);
          const rawUpdate = asRecord(rawEvent?.update);
          const ext = event as AcpSessionEvent & {
            retryAction?: unknown;
            attempt?: unknown;
            maxAttempts?: unknown;
            code?: unknown;
          };
          const detail =
            (typeof event.detail === "string" && event.detail.trim() ? event.detail.trim() : null) ??
            asString(rawUpdate?.detail) ??
            asString(rawUpdate?.additionalDetails) ??
            null;
          const rawRetryAction = ext.retryAction ?? rawUpdate?.retryAction;
          const shouldResetPending = rawRetryAction !== "none";
          const attemptMatch = event.message.match(/(\d+)\s*\/\s*(\d+)/);
          const attempt =
            typeof ext.attempt === "number" && Number.isFinite(ext.attempt)
              ? ext.attempt
              : typeof rawUpdate?.attempt === "number" && Number.isFinite(rawUpdate.attempt)
                ? rawUpdate.attempt
                : attemptMatch
                  ? Number(attemptMatch[1])
                  : null;
          const maxAttempts =
            typeof ext.maxAttempts === "number" && Number.isFinite(ext.maxAttempts)
              ? ext.maxAttempts
              : typeof rawUpdate?.maxAttempts === "number" && Number.isFinite(rawUpdate.maxAttempts)
                ? rawUpdate.maxAttempts
                : attemptMatch
                  ? Number(attemptMatch[2])
                  : null;
          const code =
            (typeof ext.code === "string" && ext.code ? ext.code : null) ??
            asString(rawUpdate?.code) ??
            null;

          // Synchronously roll back any unfinished pre-retry draft so subsequent
          // retried chunks never glue onto a truncated half-sentence.
          if (shouldResetPending) {
            this.resetPendingMessage();
          }
          const retryNotice: DurableRetryNotice = {
            message: event.message,
            detail,
            attempt,
            maxAttempts,
            code,
            updatedAt: this.kernel.now(),
          };
          this.activeRetryNotice = retryNotice;
          this.retryNoticeDirty = true;
          const hint = formatRetryStatusHint(event.message, attempt, maxAttempts);

          this.enqueueStructural(async () => {
            await this.kernel.patchLiveTurn(
              this.conversationId,
              (live) => {
                if (!live.active) return;
                this.writeFullComposedText(live);
                live.retryNotice = this.activeRetryNotice;
                if (this.activeRetryNotice) {
                  live.statusHint = hint;
                }
              },
              "immediate",
              this.ctx,
            );
          });
          return;
        }

        const dedupeKey = `${event.kind}:${event.message}:${event.resetsAt ?? ""}`;
        if (this.seenNoticeKeys.has(dedupeKey)) return;
        this.seenNoticeKeys.add(dedupeKey);
        this.enqueueStructural(async () => {
          await this.kernel.appendNotice(
            this.conversationId,
            {
              kind: event.kind,
              message: event.message,
              detail: event.detail ?? null,
              resetsAt: event.resetsAt ?? null,
            },
            this.ctx,
          );
          await this.kernel.patchLiveTurn(
            this.conversationId,
            (live) => {
              if (!live.active) return;
              live.statusHint = event.message.slice(0, 80);
            },
            "immediate",
            this.ctx,
          );
        });
        return;
      }

      case "context_usage": {
        const rawRec = asRecord((event as { raw?: unknown }).raw);
        const rawUpdate = asRecord(rawRec?.update);
        const rawPromptUsage =
          asRecord(rawRec?.usage) ?? asRecord(asRecord(rawRec?._meta)?.usage);
        const isPromptResponseUsage = Boolean(
          rawPromptUsage && event.maxTokens === undefined && rawRec?.sessionUpdate !== "usage_update",
        );
        const extPromptTokens = (event as AcpSessionEvent & { promptTokens?: unknown }).promptTokens;
        const promptTokens =
          typeof extPromptTokens === "number" && Number.isFinite(extPromptTokens)
            ? extPromptTokens
            : typeof rawUpdate?.promptTokens === "number" && Number.isFinite(rawUpdate.promptTokens)
              ? rawUpdate.promptTokens
              : typeof rawPromptUsage?.promptTokens === "number"
                ? rawPromptUsage.promptTokens
                : typeof rawPromptUsage?.prompt_tokens === "number"
                  ? rawPromptUsage.prompt_tokens
                  : undefined;
        const totalTokens =
          typeof rawPromptUsage?.totalTokens === "number"
            ? rawPromptUsage.totalTokens
            : typeof rawPromptUsage?.total_tokens === "number"
              ? rawPromptUsage.total_tokens
              : isPromptResponseUsage
                ? (event.usedTokens ?? null)
                : null;
        const thoughtTokens =
          typeof rawPromptUsage?.thoughtTokens === "number"
            ? rawPromptUsage.thoughtTokens
            : typeof rawPromptUsage?.thought_tokens === "number"
              ? rawPromptUsage.thought_tokens
              : null;

        const rawTurnSpend = asRecord(
          (event as { turnSpend?: unknown }).turnSpend ?? rawUpdate?.turnSpend,
        );
        const turnSpend: DurableTurnSpend | undefined =
          rawTurnSpend &&
          (rawTurnSpend.accounting === "turn_cumulative" || rawTurnSpend.accounting === "snapshot")
            ? {
                uncachedInputTokens:
                  typeof rawTurnSpend.uncachedInputTokens === "number" &&
                  Number.isFinite(rawTurnSpend.uncachedInputTokens)
                    ? Math.max(0, Math.floor(rawTurnSpend.uncachedInputTokens))
                    : 0,
                cachedReadTokens:
                  typeof rawTurnSpend.cachedReadTokens === "number" &&
                  Number.isFinite(rawTurnSpend.cachedReadTokens)
                    ? Math.max(0, Math.floor(rawTurnSpend.cachedReadTokens))
                    : 0,
                cachedWriteTokens:
                  typeof rawTurnSpend.cachedWriteTokens === "number" &&
                  Number.isFinite(rawTurnSpend.cachedWriteTokens)
                    ? Math.max(0, Math.floor(rawTurnSpend.cachedWriteTokens))
                    : 0,
                outputTokens:
                  typeof rawTurnSpend.outputTokens === "number" &&
                  Number.isFinite(rawTurnSpend.outputTokens)
                    ? Math.max(0, Math.floor(rawTurnSpend.outputTokens))
                    : 0,
                reasoningTokens:
                  typeof rawTurnSpend.reasoningTokens === "number" &&
                  Number.isFinite(rawTurnSpend.reasoningTokens)
                    ? Math.max(0, Math.floor(rawTurnSpend.reasoningTokens))
                    : 0,
                reasoningIncludedInOutput: rawTurnSpend.reasoningIncludedInOutput === true,
                ...(typeof rawTurnSpend.stepCount === "number" &&
                Number.isFinite(rawTurnSpend.stepCount) &&
                rawTurnSpend.stepCount > 0
                  ? { stepCount: Math.floor(rawTurnSpend.stepCount) }
                  : {}),
                ...(typeof rawTurnSpend.costUsd === "number" &&
                Number.isFinite(rawTurnSpend.costUsd) &&
                rawTurnSpend.costUsd > 0
                  ? { costUsd: rawTurnSpend.costUsd }
                  : {}),
                accounting: rawTurnSpend.accounting,
              }
            : undefined;
        const usage: Partial<DurableUsage> = {
          // Prompt response totals (e.g. OpenCode multi-step totalTokens) are per-turn
          // billing totals and must never overwrite the context-window occupancy (`used`).
          ...(isPromptResponseUsage ? {} : { usedTokens: event.usedTokens ?? null }),
          ...(event.maxTokens !== undefined ? { maxTokens: event.maxTokens } : {}),
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
          ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
          ...(totalTokens !== null ? { totalTokens } : {}),
          ...(thoughtTokens !== null ? { thoughtTokens } : {}),
          ...(event.cachedReadTokens !== undefined ? { cachedReadTokens: event.cachedReadTokens } : {}),
          ...(event.cachedWriteTokens !== undefined ? { cachedWriteTokens: event.cachedWriteTokens } : {}),
          ...(event.costUsd !== undefined ? { costUsd: event.costUsd, currency: "USD" } : {}),
          ...(turnSpend ? { turnSpend } : {}),
        };
        this.enqueueStructural(async () => {
          await this.kernel.patchLiveTurn(
            this.conversationId,
            (live) => {
              if (!live.active) return;
              live.usage = mergeDurableUsage(live.usage, usage);
            },
            "immediate",
            this.ctx,
          );
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.usage = mergeDurableUsage(meta.usage, usage);
            },
            this.ctx,
          );
        });
        return;
      }

      case "plan_proposed": {
        if (!event.text) return;
        const proposed = event.text;
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.planProposed = proposed;
            },
            this.ctx,
          );
        });
        return;
      }

      case "thread_goal": {
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.goal = event.state === "cleared" ? null : toStrictJson(event.goal ?? null);
            },
            this.ctx,
          );
        });
        return;
      }

      case "subagent_update": {
        this.enqueueStructural(async () => {
          await this.kernel.patchLiveTurn(
            this.conversationId,
            (live) => {
              if (!live.active) return;
              const prev = live.subagents[event.agentId];
              live.subagents[event.agentId] = {
                id: event.agentId,
                label: event.label ?? prev?.label ?? null,
                state: event.state ?? prev?.state ?? null,
                summary: event.summary ?? prev?.summary ?? null,
                error: event.error ?? prev?.error ?? null,
                tokens: event.tokens ?? prev?.tokens ?? null,
                parentId: event.parentAgentId ?? prev?.parentId ?? null,
                childConversationId: prev?.childConversationId ?? null,
              };
              if (event.label && (!event.state || /run|start|progress|pending/i.test(event.state))) {
                live.statusHint = `子智能体执行中: ${event.label}`;
              }
            },
            "immediate",
            this.ctx,
          );
        });
        return;
      }

      case "config_options": {
        const serialized = event.options.map((opt) => toStrictJson(opt));
        const derivedMode = extractModeFromConfigOptions(serialized);
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.configOptions = serialized;
              if (derivedMode) {
                syncMetaModeId(meta, derivedMode);
              }
            },
            this.ctx,
          );
        });
        return;
      }

      default:
        return;
    }
  }

  /**
   * Handle a raw ACP `session/update` payload (already passed through the
   * runtime dialect's `normalizeToolCallUpdate` hook by `AcpClientEngine`).
   */
  handleRawUpdate(rawParams: Record<string, unknown>, subagentContext?: { id: string; label?: string }): void {
    if (this.disposed) return;
    const u = asRecord(rawParams.update) ?? rawParams;
    const kind = asString(u.sessionUpdate);
    if (!kind) return;

    // 0. Explicit agent message item boundaries (Codex item/started & item/completed)
    if (kind === "agent_message_item") {
      const msgId = asString(u.messageId);
      const phase = asString(u.phase);
      if (!msgId || (phase !== "started" && phase !== "completed")) return;
      if (phase === "started") {
        const existingIdx = this.segmentIndexByMessageId.get(msgId);
        if (existingIdx !== undefined) {
          const existing = this.segments[existingIdx];
          if (existing && !existing.completed && !existing.sealed) {
            this.activeSegmentIndex = existingIdx;
            this.sealBeforeNextText = false;
          }
          return;
        }
        this.sealActiveSegment();
        const nextIdx = this.segments.length;
        this.segments.push({ messageId: msgId, text: "", sealed: false, completed: false });
        this.segmentIndexByMessageId.set(msgId, nextIdx);
        this.activeSegmentIndex = nextIdx;
        this.sealBeforeNextText = false;
        return;
      }

      // phase === "completed": update the segment for `msgId` idempotently in place.
      const finalText = typeof u.text === "string" && u.text.length > 0 ? u.text : null;
      const existingIdx = this.segmentIndexByMessageId.get(msgId);
      if (existingIdx !== undefined) {
        const seg = this.segments[existingIdx];
        if (seg.completed) {
          // Already finalized for this messageId; ignore duplicate completion events.
          return;
        }
        if (finalText !== null) {
          if (seg.text !== finalText) {
            seg.text = finalText;
            this.markFullTextRecompose();
          }
          if (this.activeRetryNotice !== null) {
            this.activeRetryNotice = null;
            this.retryNoticeDirty = true;
          }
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
          text: finalText ?? "",
          sealed: true,
          completed: true,
        });
        this.segmentIndexByMessageId.set(msgId, nextIdx);
        if (finalText !== null) {
          this.recordTailAppend(finalText, true);
          if (this.activeRetryNotice !== null) {
            this.activeRetryNotice = null;
            this.retryNoticeDirty = true;
          }
        }
      }
      if (this.textFullRecompose || this.pendingTextAppend.length > 0 || this.retryNoticeDirty) {
        this.progress.mark();
      }
      return;
    }

    // 1. Streaming text chunks (buffered + dynamically backpressured)
    if (kind === "agent_message_chunk") {
      const content = u.content ?? u.text;
      const text = extractTextFromContent(content);
      const chunkMessageId = asString(u.messageId);
      if (text) {
        if (!this.sawFirstText) {
          this.sawFirstText = true;
          this.onTelemetryEvent?.({ kind: "first_token", at: this.kernel.now() });
        }
        let accepted = true;
        if (chunkMessageId) {
          const existingIdx = this.segmentIndexByMessageId.get(chunkMessageId);
          if (existingIdx !== undefined) {
            const seg = this.segments[existingIdx];
            if (seg.completed) {
              // Ignore late or replayed chunks for an already completed messageId.
              accepted = false;
            } else {
              const wasEmpty = seg.text.length === 0;
              seg.text += text;
              this.sealBeforeNextText = false;
              if (existingIdx === this.segments.length - 1) {
                this.recordTailAppend(text, wasEmpty);
              } else {
                this.markFullTextRecompose();
              }
            }
          } else {
            this.sealActiveSegment();
            const nextIdx = this.segments.length;
            this.segments.push({ messageId: chunkMessageId, text, sealed: false, completed: false });
            this.segmentIndexByMessageId.set(chunkMessageId, nextIdx);
            this.activeSegmentIndex = nextIdx;
            this.sealBeforeNextText = false;
            this.recordTailAppend(text, true);
          }
        } else {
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
            this.segments.push({ messageId: null, text, sealed: false, completed: false });
            this.activeSegmentIndex = nextIdx;
            this.recordTailAppend(text, true);
          }
          this.sealBeforeNextText = false;
        }
        if (accepted) {
          if (this.activeRetryNotice !== null) {
            this.activeRetryNotice = null;
            this.retryNoticeDirty = true;
          }
          this.progress.mark();
        }
      }
      const images = extractImagesFromContent(content);
      if (images.length > 0) {
        this.enqueueStructural(async () => {
          await this.kernel.patchLiveTurn(
            this.conversationId,
            (live) => {
              if (!live.active) return;
              live.images = [...live.images, ...images].slice(-8);
            },
            "immediate",
            this.ctx,
          );
        });
      }
      const contentRec = asRecord(u.content);
      if (contentRec && contentRec.type && contentRec.type !== "text" && contentRec.type !== "image") {
        const block = toStrictJson(contentRec);
        this.enqueueStructural(async () => {
          await this.kernel.patchLiveTurn(
            this.conversationId,
            (live) => {
              if (!live.active) return;
              live.contentBlocks.push(block);
              live.statusHint = null;
            },
            "immediate",
            this.ctx,
          );
        });
      }
      return;
    }

    // 2. Streaming reasoning chunks (buffered + paced)
    if (kind === "agent_thought_chunk") {
      const text = extractTextFromContent(u.content ?? u.text);
      if (text) {
        if (!this.sawFirstThought) {
          this.sawFirstThought = true;
          this.onTelemetryEvent?.({ kind: "first_thought", at: this.kernel.now() });
        }
        const activeSeg =
          this.activeSegmentIndex !== null ? this.segments[this.activeSegmentIndex] : undefined;
        if (activeSeg && activeSeg.text.length > 0 && activeSeg.messageId === null) {
          this.sealBeforeNextText = true;
        }
        if (this.thoughtStartedAt === null) this.thoughtStartedAt = this.kernel.now();
        this.pendingThought += text;
        this.progress.mark();
      }
      return;
    }

    // 3. Streaming tool output chunks (bounded via OutputBuffer + paced)
    if (kind === "tool_call_content_chunk") {
      const callId = asString(u.toolCallId);
      if (!callId) return;
      const chunkText = extractTextFromContent(u.content ?? u.text ?? u.delta ?? u);
      if (!chunkText) return;
      const bounded = this.kernel.spool.channelFor(this.turnId, callId).push(chunkText);
      this.pendingToolOutput.set(callId, bounded);
      this.progress.mark();
      return;
    }

    // 4. Tool call created / updated (structural commit)
    if (kind === "tool_call" || kind === "tool_call_update") {
      const callId = asString(u.toolCallId) ?? `tc-${this.kernel.now()}`;
      const rawTitle = asString(u.title);
      const rawName = asString(u.name) ?? asString(asRecord(u._meta)?.toolName);
      const rawKind = asString(u.kind);
      const hasStatus = u.status !== undefined && u.status !== null;
      const mappedStatus = hasStatus ? mapRawToolStatus(u.status) : null;
      const locations = parseLocations(u.locations);
      const isGenerative =
        isGenerativeToolName(rawName, rawTitle) || hasCodemodePresentations(u.rawOutput);
      const rawInput =
        u.rawInput !== undefined
          ? isGenerative
            ? toStrictJson(u.rawInput)
            : boundToolInput(u.rawInput)
          : undefined;
      const rawError =
        u.rawError !== undefined
          ? isGenerative
            ? toStrictJson(u.rawError)
            : boundToolError(u.rawError)
          : undefined;
      const rawContent = Array.isArray(u.content)
        ? isGenerative
          ? u.content.map((c) => toStrictJson(c))
          : boundToolContentBlocks(u.content)
        : undefined;
      const exitCode = typeof u.exitCode === "number" && Number.isFinite(u.exitCode) ? u.exitCode : null;
      const telemetryStatus = mappedStatus ?? "running";
      const previousStatus = this.lastToolStatus.get(callId) ?? null;
      const becameTerminal =
        mappedStatus !== null &&
        isTerminalToolStatus(mappedStatus) &&
        (previousStatus === null || !isTerminalToolStatus(previousStatus));
      if (previousStatus === null || becameTerminal) {
        this.onTelemetryEvent?.({
          kind: becameTerminal ? "tool_end" : "tool_start",
          at: this.kernel.now(),
          toolId: callId,
          toolName: rawName,
          toolTitle: rawTitle || rawName || "Tool call",
          toolKind: rawKind,
          status: telemetryStatus,
        });
      }
      this.lastToolStatus.set(callId, telemetryStatus);

      // Bound BOTH string and oversized object rawOutput through ToolOutputSpool so
      // massive structured results (e.g. Codex commandExecution snapshots) never bloat LiveTurnDoc.
      let boundedOutput: { value: JsonValue; overflow: DurableToolCall["outputOverflow"] } | undefined;
      if (u.rawOutput !== undefined) {
        if (typeof u.rawOutput === "string") {
          if (isGenerative) {
            boundedOutput = { value: u.rawOutput, overflow: null };
          } else {
            const snap = this.kernel.spool.channelFor(this.turnId, callId).setFull(u.rawOutput);
            boundedOutput = { value: snap.text, overflow: snap.overflow };
          }
        } else {
          const strict = toStrictJson(u.rawOutput);
          if (isGenerative) {
            boundedOutput = { value: strict, overflow: null };
          } else {
            const serialized = JSON.stringify(strict);
            if (serialized.length <= DEFAULT_TOOL_OUTPUT_MAX_BYTES) {
              boundedOutput = { value: strict, overflow: null };
            } else {
              const rec = asRecord(strict);
              const primaryKey = rec
                ? OUTPUT_TEXT_KEYS.find((k) => typeof rec[k] === "string" && (rec[k] as string).length > 1024)
                : undefined;
              if (rec && primaryKey) {
                const fullText = rec[primaryKey] as string;
                const snap = this.kernel.spool.channelFor(this.turnId, callId).setFull(fullText);
                const nextRec: Record<string, JsonValue> = {};
                for (const [k, v] of Object.entries(rec as Record<string, JsonValue>)) {
                  nextRec[k] =
                    k === primaryKey ? snap.text : boundJsonField(v, MAX_TOOL_INPUT_FIELD_CHARS);
                }
                const nextSerialized = JSON.stringify(nextRec);
                if (nextSerialized.length <= DEFAULT_TOOL_OUTPUT_MAX_BYTES * 2) {
                  boundedOutput = { value: nextRec, overflow: snap.overflow };
                } else {
                  const compact: Record<string, JsonValue> = { [primaryKey]: snap.text };
                  if (typeof rec.exitCode === "number") compact.exitCode = rec.exitCode;
                  if (typeof rec.command === "string") compact.command = rec.command.slice(0, 512);
                  boundedOutput = { value: compact, overflow: snap.overflow };
                }
              } else {
                const snap = this.kernel.spool.channelFor(this.turnId, callId).setFull(serialized);
                const compact: Record<string, JsonValue> = { output: snap.text };
                if (rec && typeof rec.exitCode === "number") compact.exitCode = rec.exitCode;
                if (rec && typeof rec.command === "string") compact.command = rec.command.slice(0, 512);
                boundedOutput = { value: compact, overflow: snap.overflow };
              }
            }
          }
        }
        this.pendingToolOutput.delete(callId);
      }

      if (kind === "tool_call") {
        const activeSeg =
          this.activeSegmentIndex !== null ? this.segments[this.activeSegmentIndex] : undefined;
        if (activeSeg && activeSeg.text.length > 0) {
          this.sealActiveSegment();
        }
      }
      if (isGenerative) {
        // Reserve the placeholder segment synchronously so any subsequent text
        // chunk arriving before `enqueueStructural` commits lands AFTER the card.
        this.appendGenerativePlaceholderSegment(callId);
      }
      if (this.activeRetryNotice !== null) {
        this.activeRetryNotice = null;
        this.retryNoticeDirty = true;
      }

      const prefixedTitle =
        subagentContext && rawTitle
          ? `[${subagentContext.label || "子智能体"}] ${rawTitle}`
          : rawTitle;

      this.enqueueStructural(async () => {
        const now = this.kernel.now();
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            live.status = live.status === "starting" ? "running" : live.status;
            live.retryNotice = this.activeRetryNotice;

            const idx = live.toolCalls.findIndex((t) => t.id === callId);
            let target: DurableToolCall;
            if (idx >= 0) {
              const prev = live.toolCalls[idx];
              const nextStatus = mappedStatus ?? prev.status;
              target = {
                ...prev,
                title: prefixedTitle || prev.title,
                kind: rawKind ?? prev.kind,
                name: rawName ?? prev.name,
                status: nextStatus,
                startedAt: prev.startedAt ?? now,
                completedAt: isTerminalToolStatus(nextStatus) ? (prev.completedAt ?? now) : prev.completedAt,
                rawInput: rawInput !== undefined ? rawInput : prev.rawInput,
                locations: locations.length > 0 ? locations : prev.locations,
                rawOutput: boundedOutput !== undefined ? boundedOutput.value : prev.rawOutput,
                outputOverflow: boundedOutput !== undefined ? boundedOutput.overflow : prev.outputOverflow,
                rawError: rawError !== undefined ? rawError : prev.rawError,
                content: rawContent !== undefined ? rawContent : prev.content,
                exitCode: exitCode ?? prev.exitCode,
                subagentId: subagentContext?.id ?? prev.subagentId,
                subagentLabel: subagentContext?.label ?? prev.subagentLabel,
              };
              live.toolCalls[idx] = target;
            } else {
              const initialStatus = mappedStatus ?? (kind === "tool_call" ? "pending" : "running");
              target = {
                id: callId,
                title: prefixedTitle || rawName || "Tool call",
                kind: rawKind,
                name: rawName,
                status: initialStatus,
                startedAt: now,
                completedAt: isTerminalToolStatus(initialStatus) ? now : null,
                rawInput: rawInput ?? null,
                locations,
                rawOutput: boundedOutput?.value ?? null,
                outputOverflow: boundedOutput?.overflow ?? null,
                rawError: rawError ?? null,
                content: rawContent ?? [],
                exitCode,
                subagentId: subagentContext?.id ?? null,
                subagentLabel: subagentContext?.label ?? null,
              };
              live.toolCalls.push(target);
            }

            if (
              isGenerativeToolName(target.name, target.title) ||
              hasCodemodePresentations(target.rawOutput)
            ) {
              this.appendGenerativePlaceholderSegment(target.id);
              this.writeFullComposedText(live);
            }
            live.statusHint = isTerminalToolStatus(target.status)
              ? null
              : `正在调用 ${target.title}…`;
          },
          "immediate",
          this.ctx,
        );
      });
      return;
    }

    // 5. Execution plan & proposed plan (Plan mode / cursor/create_plan)
    if (kind === "plan") {
      const entries = parsePlanEntries(u.entries);
      this.enqueueStructural(async () => {
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            live.plan = entries;
          },
          "immediate",
          this.ctx,
        );
      });
      return;
    }

    if (kind === "plan_proposed") {
      const proposed =
        asString(u.text) ?? asString(u.plan) ?? asString(u.overview) ?? "";
      if (proposed.trim()) {
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.planProposed = proposed;
            },
            this.ctx,
          );
        });
      }
      return;
    }

    // 6. Session artifacts (compaction / subagent / message artifacts)
    if (
      kind === "compaction_update" ||
      kind === "compaction_summary_chunk" ||
      kind === "subagent_update" ||
      kind === "message_update"
    ) {
      const updateCopy = toStrictJson(u) as Record<string, unknown>;
      this.enqueueStructural(async () => {
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            const merged = applyArtifactUpdate(
              live.artifacts as unknown as SessionArtifact[],
              updateCopy as never,
            );
            live.artifacts = merged.map((a) => toStrictJson(a));
            if (kind === "compaction_update" || kind === "compaction_summary_chunk") {
              live.statusHint = "正在压缩上下文…";
            }
          },
          "immediate",
          this.ctx,
        );
      });
      return;
    }

    // 7. Usage update (fallback when not emitted via context_usage)
    if (kind === "usage_update") {
      const costRec = asRecord(u.cost);
      const metaRec = asRecord(u._meta);
      const usage: Partial<DurableUsage> = {
        usedTokens: typeof u.used === "number" ? u.used : null,
        maxTokens: typeof u.size === "number" ? u.size : null,
        ...(typeof u.promptTokens === "number"
          ? { promptTokens: u.promptTokens }
          : typeof metaRec?.promptTokens === "number"
            ? { promptTokens: metaRec.promptTokens }
            : {}),
        cachedReadTokens:
          typeof u.cachedReadTokens === "number"
            ? u.cachedReadTokens
            : typeof metaRec?.cachedReadTokens === "number"
              ? metaRec.cachedReadTokens
              : null,
        cachedWriteTokens:
          typeof u.cachedWriteTokens === "number"
            ? u.cachedWriteTokens
            : typeof metaRec?.cachedWriteTokens === "number"
              ? metaRec.cachedWriteTokens
              : null,
        costUsd: typeof costRec?.amount === "number" ? costRec.amount : null,
        currency: typeof costRec?.currency === "string" ? costRec.currency : null,
      };
      this.enqueueStructural(async () => {
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            live.usage = mergeDurableUsage(live.usage, usage);
          },
          "immediate",
          this.ctx,
        );
        await this.kernel.updateMeta(
          this.conversationId,
          (meta) => {
            meta.usage = mergeDurableUsage(meta.usage, usage);
          },
          this.ctx,
        );
      });
      return;
    }

    // 8. Session metadata updates (mode / title / commands / config options)
    if (kind === "current_mode_update" && typeof u.currentModeId === "string") {
      const modeId = u.currentModeId;
      this.enqueueStructural(async () => {
        await this.kernel.updateMeta(
          this.conversationId,
          (meta) => {
            syncMetaModeId(meta, modeId);
          },
          this.ctx,
        );
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (live.active) live.mode = modeId;
          },
          "immediate",
          this.ctx,
        );
      });
      return;
    }

    if (kind === "session_info_update") {
      const info = asRecord(u.sessionInfo) ?? u;
      const title = asString(info.title);
      const metaRec = asRecord(u._meta) ?? asRecord(info._meta);
      const goal = metaRec?.goal;
      const planProposed = asString(metaRec?.planProposed);
      if (title || goal !== undefined || planProposed) {
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              if (title) meta.title = title;
              if (goal !== undefined) meta.goal = toStrictJson(goal);
              if (planProposed) meta.planProposed = planProposed;
            },
            this.ctx,
          );
        });
      }
      return;
    }

    if (kind === "available_commands_update" && Array.isArray(u.availableCommands)) {
      const cmds = u.availableCommands.map((c) => toStrictJson(c));
      this.enqueueStructural(async () => {
        await this.kernel.updateMeta(
          this.conversationId,
          (meta) => {
            meta.availableCommands = cmds;
          },
          this.ctx,
        );
      });
      return;
    }

    if (kind === "config_option_update" || kind === "config_options_update") {
      const list = Array.isArray(u.configOptions)
        ? u.configOptions
        : u.configOption
          ? [u.configOption]
          : [];
      if (list.length === 0) return;
      const incoming = list.map((item) => toStrictJson(item));
      this.enqueueStructural(async () => {
        await this.kernel.updateMeta(
          this.conversationId,
          (meta) => {
            if (Array.isArray(u.configOptions)) {
              meta.configOptions = incoming;
              return;
            }
            for (const opt of incoming) {
              const rec = asRecord(opt);
              const id = asString(rec?.id);
              if (!id) continue;
              const idx = meta.configOptions.findIndex((existing) => asRecord(existing)?.id === id);
              if (idx >= 0) meta.configOptions[idx] = opt;
              else meta.configOptions.push(opt);
            }
          },
          this.ctx,
        );
      });
    }
  }

  /** Flush all buffered streaming text/thought/tool chunks and wait for all queued writes. */
  async flush(): Promise<void> {
    const waiters = await this.progress.stop();
    await this.serializedOps;
    await this.flushBufferedDeltas("immediate");
    for (const waiter of waiters) waiter.resolve();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.flush();
  }

  private enqueueStructural(op: () => Promise<void>): void {
    this.serializedOps = this.serializedOps
      .then(async () => {
        await this.flushBufferedDeltas("immediate");
        await op();
      })
      .catch((err) => {
        console.error(`[TurnEventProjector:${this.turnId}] structural op failed:`, err);
      });
  }

  private async flushBufferedDeltas(mode: "immediate" | "deferred"): Promise<number> {
    const fullRecompose = this.textFullRecompose;
    const composedText = fullRecompose ? this.composeText() : null;
    const appendDelta = fullRecompose ? "" : this.pendingTextAppend;
    const retryNoticeDirty = this.retryNoticeDirty;
    const retryNotice = this.activeRetryNotice;
    const thought = this.pendingThought;
    const thoughtStartedAt = this.thoughtStartedAt;
    const toolDeltas = new Map(this.pendingToolOutput);

    if (!fullRecompose && !appendDelta && !retryNoticeDirty && !thought && toolDeltas.size === 0) {
      return 0;
    }

    if (fullRecompose && composedText !== null) {
      this.textFullRecompose = false;
      this.syncComposedTail(composedText);
    }
    this.pendingTextAppend = "";
    this.retryNoticeDirty = false;
    this.pendingThought = "";
    this.pendingToolOutput.clear();

    await this.kernel.patchLiveTurn(
      this.conversationId,
      (live) => {
        if (!live.active) return;
        if (live.status === "starting") live.status = "running";
        let hasFreshOutput = false;
        if (composedText !== null) {
          hasFreshOutput = writeLiveText(live, composedText);
        } else if (appendDelta.length > 0) {
          appendText(live as Draft<LiveTurnState>, "text", appendDelta);
          hasFreshOutput = true;
        }
        if (hasFreshOutput && !retryNotice) {
          live.statusHint = null;
        }
        if (hasFreshOutput && live.thoughtTiming && live.thoughtTiming.completedAt === null) {
          live.thoughtTiming = {
            ...live.thoughtTiming,
            completedAt: this.kernel.now(),
          };
        }
        if (retryNoticeDirty) {
          live.retryNotice = retryNotice;
          if (!retryNotice && !thought && live.text.length > 0) {
            live.statusHint = null;
          }
        }
        if (thought) {
          appendText(live as Draft<LiveTurnState>, "thought", thought);
          if (!live.thoughtTiming) {
            live.thoughtTiming = {
              startedAt: thoughtStartedAt ?? this.kernel.now(),
              completedAt: null,
            };
          }
          if (!live.text && !retryNotice) live.statusHint = "正在思考…";
        }
        for (const [callId, delta] of toolDeltas) {
          const idx = live.toolCalls.findIndex((t) => t.id === callId);
          if (idx >= 0) {
            live.toolCalls[idx].rawOutput = delta.text;
            live.toolCalls[idx].outputOverflow = delta.overflow;
          } else {
            live.toolCalls.push({
              id: callId,
              title: "Tool call",
              kind: null,
              name: null,
              status: "running",
              startedAt: this.kernel.now(),
              completedAt: null,
              rawInput: null,
              locations: [],
              rawOutput: delta.text,
              rawError: null,
              content: [],
              outputOverflow: delta.overflow,
              exitCode: null,
              subagentId: null,
              subagentLabel: null,
            });
          }
        }
      },
      mode,
      this.ctx,
    );

    // Return 0 so Progress never inserts an artificial byte-rate sleep on top of
    // real async commit backpressure; bursts arriving mid-commit still coalesce.
    return 0;
  }
}
