import { randomUUID } from "node:crypto";
import {
  hasCodemodePresentations,
  isGenerativeToolName,
} from "../durable/projector-payload";
import {
  parseMessageSegmentPhase,
  TurnTextSegmentBuffer,
} from "../durable/projector-segments";
import {
  isTerminalToolStatus,
  mapRawToolStatus,
  toStrictJson,
  type DurableImage,
  type DurablePromptBlock,
  type DurableToolCall,
  type TranscriptEntryView,
  type TurnEntryData,
  type UserEntryData,
} from "../../shared/durable-types";

export interface SendMessageInput {
  requestId?: string;
  text: string;
  displayText?: string;
  blocks?: DurablePromptBlock[];
  images?: DurableImage[];
  delivery?: "auto" | "queue" | "steer" | "interrupt";
}

export type SendMessageResult =
  | { outcome: "started"; turnId: string; userEntryId: number; duplicate: boolean }
  | { outcome: "queued"; submissionId: number; duplicate: boolean }
  | { outcome: "steered"; turnId: string };

export interface ForkConversationOptions {
  atEntryId?: number;
  upToMessageId?: string;
  lastTurnId?: string;
  beforeTurnId?: string;
  cwd?: string | null;
  title?: string | null;
}

export interface RewindConversationOptions {
  targetEntryId?: number;
  numTurns?: number;
  userMessageId?: string;
  checkpointId?: string;
  beforeTurnId?: string;
  dryRun?: boolean;
}

export interface CompactConversationOptions {
  instructions?: string;
}

export interface ActiveWorkSummary {
  runningConversations: number[];
  activeTurns: number;
  pendingPermissions: number;
  pendingElicitations: number;
  connectedAgents: string[];
  draining: boolean;
}

export interface ResumePersistedWorkOptions {
  /** Conversations whose in-flight turns were just recovered as `interrupted` during boot. */
  recoveredConversations?: readonly number[];
  /** Conversations whose running background tasks were just recovered as `interrupted` during boot. */
  recoveredBackgroundTaskConversations?: readonly number[];
  /** Automatically drain queued `InboxDoc` prompts on non-interrupted conversations (default: true). */
  autoDrainInbox?: boolean;
  /** Automatically resume turns interrupted by crash/restart (default: true unless AUTUMNFLOW_AUTO_RESUME_INTERRUPTED=0). */
  autoResumeInterrupted?: boolean;
  /** Maximum consecutive auto-resume crash retries before circuit-breaking to manual resume (default: 2). */
  maxAutoResumeAttempts?: number;
  /** Maximum age (ms) of an interrupted turn eligible for auto-resume when not freshly recovered from LiveTurnDoc (default: 30m). */
  maxInterruptedAgeMs?: number;
}

export interface ResumePersistedWorkReport {
  drainedConversations: number[];
  resumedConversations: number[];
  deferredInboxConversations: number[];
  circuitBrokenConversations: number[];
}

export function countConsecutiveInterruptedAutoResumes(entries: readonly TranscriptEntryView[]): number {
  const userById = new Map<number, UserEntryData>();
  for (const entry of entries) {
    if (entry.kind === "af.user") userById.set(entry.id, entry.data);
  }
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind !== "af.turn") continue;
    if (entry.data.status !== "interrupted") break;
    const user = entry.data.userEntryId !== null ? userById.get(entry.data.userEntryId) : undefined;
    if (user?.requestId?.startsWith("auto-resume-")) {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

export function buildAutoResumePrompt(
  entries: readonly TranscriptEntryView[],
  interruptedTurn: TurnEntryData,
): string {
  // Find the last non-auto-resume user request so even if the remote session fell back
  // to a fresh ACP session, the agent still knows the original user goal.
  let originalGoal = "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind === "af.user" && !entry.data.requestId?.startsWith("auto-resume-")) {
      originalGoal = entry.data.text.trim();
      break;
    }
  }

  const completedTools = interruptedTurn.toolCalls
    .filter((tc) => tc.status === "completed")
    .slice(-12)
    .map((tc) => `- [已完成] ${tc.title || tc.name || tc.id}`);
  const interruptedTools = interruptedTurn.toolCalls
    .filter((tc) => tc.status !== "completed")
    .slice(-8)
    .map((tc) => `- [中断于 ${tc.status}] ${tc.title || tc.name || tc.id}`);

  const partialTail = interruptedTurn.text.trim().slice(-400);
  const lines: string[] = [
    "上一轮因后台进程异常中断，系统已在进程重启后自动恢复执行。请基于当前会话上下文继续完成剩余任务，切勿重复已完成的步骤。",
  ];
  if (originalGoal) {
    lines.push(`\n【原始任务目标】\n${originalGoal.slice(0, 800)}`);
  }
  if (completedTools.length > 0) {
    lines.push(`\n【中断前已完成的工具调用】\n${completedTools.join("\n")}`);
  }
  if (interruptedTools.length > 0) {
    lines.push(`\n【中断时未完成/被取消的工具调用（请先核对状态再决定是否重试）】\n${interruptedTools.join("\n")}`);
  }
  if (partialTail) {
    lines.push(`\n【中断前已输出的末尾内容摘要】\n${partialTail}`);
  }
  return lines.join("\n");
}

export function normalizePromptBlocks(input: SendMessageInput): DurablePromptBlock[] {
  const incoming = input.blocks && input.blocks.length > 0 ? [...input.blocks] : [];
  const blocks: DurablePromptBlock[] = [];
  const hasLeadingText =
    incoming.length > 0 &&
    incoming[0].type === "text" &&
    incoming[0].text === input.text;

  if (input.text.length > 0 && !hasLeadingText) {
    blocks.push({ type: "text", text: input.text });
  }

  if (incoming.length > 0) {
    blocks.push(...incoming);
    return blocks;
  }

  for (const img of input.images ?? []) {
    blocks.push({
      type: "image",
      data: img.src,
      mimeType: img.mimeType,
      name: img.name ?? null,
    });
  }
  return blocks;
}

function extractTextFromChunk(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const rec = value as Record<string, unknown>;
  if (typeof rec.text === "string") return rec.text;
  if (rec.content !== undefined) return extractTextFromChunk(rec.content);
  if (Array.isArray(value)) return value.map(extractTextFromChunk).filter(Boolean).join("");
  return "";
}

/**
 * Fold replayed `session/load` ACP updates into clean immutable Durable entries
 * (`af.user` + `af.turn`) for imported sessions.
 */
export function foldReplayedUpdatesToEntries(
  updates: readonly Record<string, unknown>[],
  now: number,
): Array<{ kind: "af.user"; data: UserEntryData } | { kind: "af.turn"; data: TurnEntryData }> {
  const entries: Array<
    { kind: "af.user"; data: UserEntryData } | { kind: "af.turn"; data: TurnEntryData }
  > = [];

  let currentUserText = "";
  let currentTurn: {
    textBuffer: TurnTextSegmentBuffer;
    thought: string;
    toolCalls: DurableToolCall[];
    model: string | null;
    mode: string | null;
  } | null = null;

  const flushUser = () => {
    if (!currentUserText.trim()) {
      currentUserText = "";
      return;
    }
    const text = currentUserText;
    currentUserText = "";
    entries.push({
      kind: "af.user",
      data: {
        requestId: null,
        text,
        displayText: text,
        blocks: [{ type: "text", text }],
        images: [],
        externalMessageId: null,
        createdAt: now,
      },
    });
  };

  const flushTurn = () => {
    if (!currentTurn) return;
    const { text, progressText } = currentTurn.textBuffer.partitionForSettlement();
    if (
      !text.trim() &&
      !(progressText ?? "").trim() &&
      !currentTurn.thought.trim() &&
      currentTurn.toolCalls.length === 0
    ) {
      currentTurn = null;
      return;
    }
    const turn = currentTurn;
    currentTurn = null;
    entries.push({
      kind: "af.turn",
      data: {
        turnId: `import-${randomUUID()}`,
        externalTurnId: null,
        userEntryId: null,
        status: "done",
        stopReason: "end_turn",
        errorMessage: null,
        errorKind: null,
        errorNextAction: null,
        text,
        progressText,
        thought: turn.thought || null,
        thoughtTiming: null,
        toolCalls: turn.toolCalls,
        plan: [],
        contentBlocks: [],
        artifacts: [],
        images: [],
        usage: null,
        model: turn.model,
        mode: turn.mode,
        startedAt: now,
        completedAt: now,
      },
    });
  };

  const ensureTurn = () => {
    flushUser();
    if (!currentTurn) {
      currentTurn = {
        textBuffer: new TurnTextSegmentBuffer(),
        thought: "",
        toolCalls: [],
        model: null,
        mode: null,
      };
    }
    return currentTurn;
  };

  for (const params of updates) {
    const rawUpdate =
      params.update && typeof params.update === "object"
        ? (params.update as Record<string, unknown>)
        : params;
    const kind = String(rawUpdate.sessionUpdate ?? rawUpdate.type ?? "");

    if (kind === "user_message_chunk" || kind === "user_message") {
      flushTurn();
      currentUserText += extractTextFromChunk(rawUpdate.content ?? rawUpdate.text);
      continue;
    }

    if (kind === "agent_message_item") {
      const msgId = typeof rawUpdate.messageId === "string" && rawUpdate.messageId ? rawUpdate.messageId : null;
      const phase = typeof rawUpdate.phase === "string" ? rawUpdate.phase : "";
      const messagePhase = parseMessageSegmentPhase(rawUpdate.messagePhase);
      if (msgId && (phase === "started" || phase === "completed")) {
        const turn = ensureTurn();
        if (phase === "started") {
          turn.textBuffer.handleMessageItemStarted(msgId, messagePhase);
        } else {
          const finalText = typeof rawUpdate.text === "string" && rawUpdate.text.length > 0 ? rawUpdate.text : null;
          turn.textBuffer.handleMessageItemCompleted(msgId, finalText, messagePhase);
        }
      }
      continue;
    }

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const turn = ensureTurn();
      const text = extractTextFromChunk(rawUpdate.content ?? rawUpdate.text);
      const msgId = typeof rawUpdate.messageId === "string" && rawUpdate.messageId ? rawUpdate.messageId : null;
      if (text) {
        turn.textBuffer.handleMessageChunk(text, msgId);
      }
      continue;
    }

    if (kind === "agent_thought_chunk" || kind === "agent_thought") {
      const turn = ensureTurn();
      const text = extractTextFromChunk(rawUpdate.content ?? rawUpdate.text);
      if (text) {
        turn.textBuffer.markThoughtPause();
        turn.thought += text;
      }
      continue;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const turn = ensureTurn();
      const id = String(rawUpdate.toolCallId ?? rawUpdate.id ?? `tc-${turn.toolCalls.length + 1}`);
      const rawName = typeof rawUpdate.name === "string" ? rawUpdate.name : null;
      const rawTitle = typeof rawUpdate.title === "string" && rawUpdate.title ? rawUpdate.title : null;
      const isGenerative =
        isGenerativeToolName(rawName, rawTitle) || hasCodemodePresentations(rawUpdate.rawOutput);
      let tc = turn.toolCalls.find((t) => t.id === id);
      if (!tc) {
        if (!isGenerative) {
          turn.textBuffer.markNonGenerativeToolCall();
        } else {
          turn.textBuffer.appendGenerativePlaceholderSegment(id);
        }
        tc = {
          id,
          title: rawTitle ?? id,
          kind: typeof rawUpdate.kind === "string" ? rawUpdate.kind : null,
          name: rawName,
          status: mapRawToolStatus(rawUpdate.status),
          startedAt: now,
          completedAt: null,
          rawInput: toStrictJson(rawUpdate.rawInput ?? null),
          locations: [],
          rawOutput: toStrictJson(rawUpdate.rawOutput ?? null),
          rawError: toStrictJson(rawUpdate.rawError ?? null),
          content: Array.isArray(rawUpdate.content)
            ? rawUpdate.content.map((c) => toStrictJson(c))
            : [],
          outputOverflow: null,
          exitCode: typeof rawUpdate.exitCode === "number" ? rawUpdate.exitCode : null,
          subagentId: null,
          subagentLabel: null,
        };
        turn.toolCalls.push(tc);
      } else {
        if (typeof rawUpdate.title === "string" && rawUpdate.title) tc.title = rawUpdate.title;
        if (rawUpdate.status !== undefined) tc.status = mapRawToolStatus(rawUpdate.status);
        if (rawUpdate.rawInput !== undefined) tc.rawInput = toStrictJson(rawUpdate.rawInput);
        if (rawUpdate.rawOutput !== undefined) tc.rawOutput = toStrictJson(rawUpdate.rawOutput);
        if (rawUpdate.rawError !== undefined) tc.rawError = toStrictJson(rawUpdate.rawError);
        if (Array.isArray(rawUpdate.content)) {
          tc.content = rawUpdate.content.map((c) => toStrictJson(c));
        }
        if (isTerminalToolStatus(tc.status)) tc.completedAt = now;
      }
    }
  }

  flushUser();
  flushTurn();
  return entries;
}
