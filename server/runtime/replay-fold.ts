import { randomUUID } from "node:crypto";
import {
  isTerminalToolStatus,
  mapRawToolStatus,
  toStrictJson,
  type DurableImage,
  type DurablePromptBlock,
  type DurableToolCall,
  type TurnEntryData,
  type UserEntryData,
} from "../../shared/durable-types";

export interface SendMessageInput {
  requestId?: string;
  text: string;
  displayText?: string;
  blocks?: DurablePromptBlock[];
  images?: DurableImage[];
  delivery?: "auto" | "queue" | "steer";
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
  /** Automatically drain queued `InboxDoc` prompts on non-interrupted conversations (default: true). */
  autoDrainInbox?: boolean;
  /** Automatically resume turns interrupted by restart (default: false unless opted in). */
  autoResumeInterrupted?: boolean;
}

export interface ResumePersistedWorkReport {
  drainedConversations: number[];
  resumedConversations: number[];
  deferredInboxConversations: number[];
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
    text: string;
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
    if (
      !currentTurn.text.trim() &&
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
        text: turn.text,
        progressText: null,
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
      currentTurn = { text: "", thought: "", toolCalls: [], model: null, mode: null };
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

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const turn = ensureTurn();
      turn.text += extractTextFromChunk(rawUpdate.content ?? rawUpdate.text);
      continue;
    }

    if (kind === "agent_thought_chunk" || kind === "agent_thought") {
      const turn = ensureTurn();
      turn.thought += extractTextFromChunk(rawUpdate.content ?? rawUpdate.text);
      continue;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const turn = ensureTurn();
      const id = String(rawUpdate.toolCallId ?? rawUpdate.id ?? `tc-${turn.toolCalls.length + 1}`);
      let tc = turn.toolCalls.find((t) => t.id === id);
      if (!tc) {
        tc = {
          id,
          title: typeof rawUpdate.title === "string" && rawUpdate.title ? rawUpdate.title : id,
          kind: typeof rawUpdate.kind === "string" ? rawUpdate.kind : null,
          name: typeof rawUpdate.name === "string" ? rawUpdate.name : null,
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
