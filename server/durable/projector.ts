/**
 * Single authoritative ACP / native-dialect event projector into Durable state.
 *
 * Replaces the three drifting reducers that previously lived in `useChatSend`,
 * `useTurnRecovery`, and `universal-api.ts`.
 *
 * Architecture:
 * - High-frequency token/thought/tool-output deltas buffer in memory and flush
 *   via `@earendil-works/chord/output`'s `Progress` (adaptive pacing, 0ms floor)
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
  type DurableRetryNotice,
  type DurableToolCall,
  type LiveTurnState,
} from "../../shared/durable-types";
import type { AutumnFlowDurableKernel } from "./kernel";
import type { TurnTelemetryEvent } from "../observability";
import {
  extractMetaToolSignals,
} from "../runtime/antigravity-dialect";
import {
  asRecord,
  asString,
  boundToolContentBlocks,
  boundToolError,
  boundToolInput,
  boundToolRawOutput,
  extractImagesFromContent,
  extractTextFromContent,
  hasCodemodePresentations,
  isGenerativeToolName,
  parseContextUsageEvent,
  parseLocations,
  parsePlanEntriesFromUpdate,
  parseRawUsageUpdate,
  parseRetryNoticeEvent,
} from "./projector-payload";
import {
  parseMessageSegmentPhase,
  TurnTextSegmentBuffer,
  writeLiveText,
  type SettledTextPartition,
} from "./projector-segments";

export { extractTextFromContent };

/** Dynamic backpressure pacing: 0ms artificial floor; coalesces bursts only while a commit is in flight. */
const DEFAULT_PROJECTOR_COMMIT_INTERVAL_MS = 0;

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
  private readonly textBuffer = new TurnTextSegmentBuffer();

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

  /** Tracks notice keys seen in this turn for deduplicating normalized + raw streams. */
  private readonly seenNoticeKeys = new Set<string>();
  private serializedOps: Promise<void> = Promise.resolve();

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
   */
  handleSessionEvent(event: AcpSessionEvent): void {
    if (this.disposed) return;

    switch (event.type) {
      case "provider_notice": {
        if (event.kind === "retry") {
          const { notice, hint, shouldResetPending } = parseRetryNoticeEvent(
            event,
            this.kernel.now(),
          );
          // Synchronously roll back any unfinished pre-retry draft so subsequent
          // retried chunks never glue onto a truncated half-sentence.
          if (shouldResetPending) {
            this.textBuffer.resetPendingMessage();
          }
          this.activeRetryNotice = notice;
          this.retryNoticeDirty = true;

          this.enqueueStructural(async () => {
            await this.kernel.patchLiveTurn(
              this.conversationId,
              (live) => {
                if (!live.active) return;
                this.textBuffer.writeFullComposedText(live);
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
        const usage = parseContextUsageEvent(event);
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
        const goalRec = asRecord(event.goal);
        const goalFocus =
          event.state === "set"
            ? (asString(goalRec?.status) ?? asString(goalRec?.title) ?? null)
            : null;
        this.enqueueStructural(async () => {
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.goal = event.state === "cleared" ? null : toStrictJson(event.goal ?? null);
            },
            this.ctx,
          );
          if (goalFocus) {
            await this.kernel.patchLiveTurn(
              this.conversationId,
              (live) => {
                if (!live.active) return;
                if (!live.focusSummary) live.focusSummary = goalFocus;
              },
              "immediate",
              this.ctx,
            );
          }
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
              if (
                event.label &&
                (!event.state || /run|start|progress|pending/i.test(event.state))
              ) {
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
  handleRawUpdate(
    rawParams: Record<string, unknown>,
    subagentContext?: { id: string; label?: string },
  ): void {
    if (this.disposed) return;
    const u = asRecord(rawParams.update) ?? rawParams;
    const kind = asString(u.sessionUpdate);
    if (!kind) return;

    // 0. Explicit agent message item boundaries (Codex item/started & item/completed)
    if (kind === "agent_message_item") {
      const msgId = asString(u.messageId);
      const phase = asString(u.phase);
      const messagePhase = parseMessageSegmentPhase(u.messagePhase);
      if (!msgId || (phase !== "started" && phase !== "completed")) return;
      if (phase === "started") {
        this.textBuffer.handleMessageItemStarted(msgId, messagePhase);
        return;
      }
      const finalText = typeof u.text === "string" && u.text.length > 0 ? u.text : null;
      const { acceptedFinalText, needsFlush } = this.textBuffer.handleMessageItemCompleted(
        msgId,
        finalText,
        messagePhase,
      );
      if (acceptedFinalText && this.activeRetryNotice !== null) {
        this.activeRetryNotice = null;
        this.retryNoticeDirty = true;
      }
      if (needsFlush || this.retryNoticeDirty) {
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
        const accepted = this.textBuffer.handleMessageChunk(text, chunkMessageId);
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
      if (
        contentRec &&
        contentRec.type &&
        contentRec.type !== "text" &&
        contentRec.type !== "image"
      ) {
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
        this.textBuffer.markThoughtPause();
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
      this.handleToolCallUpdate(kind, u, subagentContext);
      return;
    }

    // 5. Execution plan & proposed plan (Plan mode / cursor/create_plan / Codex turn/plan/updated)
    if (kind === "plan") {
      const entries = parsePlanEntriesFromUpdate(u);
      if (entries === null) return;
      const activeStep = entries.find((entry) => entry.status === "in_progress") ?? null;
      this.enqueueStructural(async () => {
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            const focusCameFromPlan = Boolean(
              live.focusSummary &&
                (live.plan.some((p) => p.content === live.focusSummary) ||
                  entries.some((p) => p.content === live.focusSummary)),
            );
            live.plan = entries;
            if (activeStep && (!live.focusSummary || focusCameFromPlan)) {
              live.focusSummary = activeStep.content;
              live.statusHint = activeStep.content;
            }
          },
          "immediate",
          this.ctx,
        );
      });
      return;
    }

    if (kind === "plan_proposed") {
      const proposed = asString(u.text) ?? asString(u.plan) ?? asString(u.overview) ?? "";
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
      const usage = parseRawUsageUpdate(u);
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
    this.handleMetadataRawUpdate(kind, u);
  }

  private handleToolCallUpdate(
    kind: "tool_call" | "tool_call_update",
    u: Record<string, unknown>,
    subagentContext?: { id: string; label?: string },
  ): void {
    const callId = asString(u.toolCallId) ?? `tc-${this.kernel.now()}`;
    const rawTitle = asString(u.title);
    const rawName = asString(u.name) ?? asString(asRecord(u._meta)?.toolName);
    const rawKind = asString(u.kind);
    const metaSignals = extractMetaToolSignals(u);

    // Pure meta-status/planning tools (`update_focus`, `update_steps`, `task_boundary`,
    // `todo_write`) update first-class Durable focus/plan/goal state directly instead
    // of cluttering the tool card list with empty meta rows.
    if (metaSignals.isMetaTool) {
      this.enqueueStructural(async () => {
        await this.kernel.patchLiveTurn(
          this.conversationId,
          (live) => {
            if (!live.active) return;
            live.status = live.status === "starting" ? "running" : live.status;
            const stubIdx = live.toolCalls.findIndex((t) => t.id === callId);
            if (stubIdx >= 0) {
              live.toolCalls.splice(stubIdx, 1);
            }
            if (metaSignals.focusSummary) {
              const focusCameFromPlan = Boolean(
                live.focusSummary &&
                  (live.plan.some((p) => p.content === live.focusSummary) ||
                    metaSignals.planEntries?.some((p) => p.content === live.focusSummary)),
              );
              if (!metaSignals.focusSummaryIsFallback || !live.focusSummary || focusCameFromPlan) {
                live.focusSummary = metaSignals.focusSummary;
                live.statusHint = metaSignals.focusSummary;
              }
            }
            if (metaSignals.planEntries) {
              live.plan = metaSignals.planEntries;
            }
          },
          "immediate",
          this.ctx,
        );
        if (metaSignals.goalUpdate) {
          const goalUpdate = metaSignals.goalUpdate;
          await this.kernel.updateMeta(
            this.conversationId,
            (meta) => {
              meta.goal =
                goalUpdate.state === "cleared" ? null : toStrictJson(goalUpdate.goal);
            },
            this.ctx,
          );
        }
      });
      return;
    }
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
    const exitCode =
      typeof u.exitCode === "number" && Number.isFinite(u.exitCode) ? u.exitCode : null;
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

    const boundedOutput =
      u.rawOutput !== undefined
        ? boundToolRawOutput(u.rawOutput, isGenerative, this.kernel.spool, this.turnId, callId)
        : undefined;
    if (u.rawOutput !== undefined) {
      this.pendingToolOutput.delete(callId);
    }

    if (!isGenerative && (kind === "tool_call" || previousStatus === null)) {
      this.textBuffer.markNonGenerativeToolCall();
    } else if (kind === "tool_call") {
      this.textBuffer.sealActiveSegmentIfNonEmpty();
    }
    if (isGenerative) {
      // Reserve the placeholder segment synchronously so any subsequent text
      // chunk arriving before `enqueueStructural` commits lands AFTER the card.
      this.textBuffer.appendGenerativePlaceholderSegment(callId);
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
              completedAt: isTerminalToolStatus(nextStatus)
                ? (prev.completedAt ?? now)
                : prev.completedAt,
              rawInput: rawInput !== undefined ? rawInput : prev.rawInput,
              locations: locations.length > 0 ? locations : prev.locations,
              rawOutput: boundedOutput !== undefined ? boundedOutput.value : prev.rawOutput,
              outputOverflow:
                boundedOutput !== undefined ? boundedOutput.overflow : prev.outputOverflow,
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
            this.textBuffer.appendGenerativePlaceholderSegment(target.id);
            this.textBuffer.writeFullComposedText(live);
          }
          live.statusHint = isTerminalToolStatus(target.status)
            ? null
            : `正在调用 ${target.title}…`;
        },
        "immediate",
        this.ctx,
      );
      if (metaSignals.planProposed) {
        const proposed = metaSignals.planProposed;
        await this.kernel.updateMeta(
          this.conversationId,
          (meta) => {
            meta.planProposed = proposed;
          },
          this.ctx,
        );
      }
    });
  }

  private handleMetadataRawUpdate(kind: string, u: Record<string, unknown>): void {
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
      const focus = asString(metaRec?.focus) ?? asString(metaRec?.focusSummary);
      if (title || goal !== undefined || planProposed || focus) {
        this.enqueueStructural(async () => {
          if (title || goal !== undefined || planProposed) {
            await this.kernel.updateMeta(
              this.conversationId,
              (meta) => {
                if (title) meta.title = title;
                if (goal !== undefined) meta.goal = toStrictJson(goal);
                if (planProposed) meta.planProposed = planProposed;
              },
              this.ctx,
            );
          }
          if (focus) {
            await this.kernel.patchLiveTurn(
              this.conversationId,
              (live) => {
                if (!live.active) return;
                live.focusSummary = focus;
              },
              "immediate",
              this.ctx,
            );
          }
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
              const idx = meta.configOptions.findIndex(
                (existing) => asRecord(existing)?.id === id,
              );
              if (idx >= 0) meta.configOptions[idx] = opt;
              else meta.configOptions.push(opt);
            }
          },
          this.ctx,
        );
      });
    }
  }

  /** Compute the settled `text` (final conclusion) + `progressText` (intermediate commentary) partition. */
  getSettledTextPartition(): SettledTextPartition {
    return this.textBuffer.partitionForSettlement();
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
    const { fullRecompose, composedText, appendDelta } = this.textBuffer.takeFlushPayload();
    const retryNoticeDirty = this.retryNoticeDirty;
    const retryNotice = this.activeRetryNotice;
    const thought = this.pendingThought;
    const thoughtStartedAt = this.thoughtStartedAt;
    const toolDeltas = new Map(this.pendingToolOutput);

    if (!fullRecompose && !appendDelta && !retryNoticeDirty && !thought && toolDeltas.size === 0) {
      return 0;
    }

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
