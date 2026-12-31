import type { AcpSessionEvent } from "@yitom/acp-client";
import {
  toStrictJson,
  type DurableImage,
  type DurablePlanEntry,
  type DurableRetryNotice,
  type DurableToolCall,
  type DurableToolLocation,
  type DurableTurnSpend,
  type DurableUsage,
  type JsonValue,
} from "../../shared/durable-types";
import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, type ToolOutputSpool } from "./output-spool";
import {
  redactVaultSecretsInJson,
  redactVaultSecretsText,
} from "../universal/secrets-vault";

const MAX_TOOL_INPUT_BYTES = 16 * 1024;
const MAX_TOOL_INPUT_FIELD_CHARS = 4 * 1024;
const MAX_TOOL_ERROR_BYTES = 16 * 1024;
const MAX_TOOL_CONTENT_TEXT_CHARS = 16 * 1024;
const MAX_TOOL_DIFF_TEXT_CHARS = 32 * 1024;
const OUTPUT_TEXT_KEYS = [
  "aggregatedOutput",
  "output",
  "stdout",
  "text",
  "result",
  "content",
] as const;

const GENERATIVE_TOOL_NAMES = new Set([
  "present_gen_ui",
  "patch_gen_ui",
  "show_interactive_card",
  "render_editorial_diagram",
  "render_react_sandbox",
  "prompt_form",
]);

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function isGenerativeToolName(name?: string | null, title?: string | null): boolean {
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

export function hasCodemodePresentations(rawOutput: unknown): boolean {
  const rec = asRecord(rawOutput);
  if (!rec) return false;
  const structured = asRecord(rec.structuredContent) ?? rec;
  return (
    structured.kind === "codemode-result" &&
    Array.isArray(structured.presentations) &&
    structured.presentations.length > 0
  );
}

export function formatRetryStatusHint(
  message: string,
  attempt: number | null,
  maxAttempts: number | null,
): string {
  if (attempt !== null && maxAttempts !== null && /reconnect/i.test(message)) {
    return `正在重新连接 ${attempt}/${maxAttempts}`;
  }
  return message.slice(0, 80);
}

export function extractTextFromContent(value: unknown): string {
  if (typeof value === "string") return redactVaultSecretsText(value);
  const rec = asRecord(value);
  if (rec) {
    if (typeof rec.text === "string") return redactVaultSecretsText(rec.text);
    if (rec.content !== undefined) return extractTextFromContent(rec.content);
  }
  if (Array.isArray(value)) {
    return value.map(extractTextFromContent).filter(Boolean).join("");
  }
  return "";
}

export function extractImagesFromContent(value: unknown): DurableImage[] {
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

export function parseLocations(raw: unknown): DurableToolLocation[] {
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

export function normalizePlanEntryStatus(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "completed" || normalized === "done" || normalized === "complete") {
    return "completed";
  }
  if (
    normalized === "in_progress" ||
    normalized === "in-progress" ||
    normalized === "inprogress" ||
    normalized === "running" ||
    normalized === "active"
  ) {
    return "in_progress";
  }
  if (normalized === "paused" || normalized === "interrupted") {
    return "paused";
  }
  if (
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "skipped" ||
    normalized === "failed"
  ) {
    return "cancelled";
  }
  if (normalized === "pending" || normalized === "todo" || normalized === "queued") {
    return "pending";
  }
  return raw.trim();
}

export function parsePlanEntries(raw: unknown): DurablePlanEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: DurablePlanEntry[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const content =
      asString(rec.content)?.trim() ??
      asString(rec.step)?.trim() ??
      asString(rec.title)?.trim() ??
      asString(rec.text)?.trim() ??
      asString(rec.task)?.trim();
    if (!content) continue;
    out.push({
      content,
      priority: asString(rec.priority)?.trim() ?? null,
      status: normalizePlanEntryStatus(rec.status),
    });
  }
  return out;
}

/**
 * Extract structured plan entries from a raw ACP / Codex `plan` session update.
 * Returns `null` when the payload carries no structured plan array (e.g., Codex
 * `item/plan/delta` text chunks) so callers never clobber an active checklist.
 */
export function parsePlanEntriesFromUpdate(
  update: Record<string, unknown>,
): DurablePlanEntry[] | null {
  const list = Array.isArray(update.entries)
    ? update.entries
    : Array.isArray(update.plan)
      ? update.plan
      : Array.isArray(update.steps)
        ? update.steps
        : Array.isArray(update.todos)
          ? update.todos
          : null;
  if (!list) return null;
  return parsePlanEntries(list);
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const keepHead = Math.floor(maxChars * 0.6);
  const keepTail = Math.max(0, maxChars - keepHead);
  const omitted = text.length - keepHead - keepTail;
  return `${text.slice(0, keepHead)}\n…[已省略 ${omitted.toLocaleString()} 字符]…\n${text.slice(text.length - keepTail)}`;
}

export function boundJsonField(value: JsonValue, maxFieldChars: number, depth = 0): JsonValue {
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

export function boundToolInput(raw: unknown): JsonValue {
  const strict = redactVaultSecretsInJson(toStrictJson(raw));
  const serialized = JSON.stringify(strict);
  if (serialized.length <= MAX_TOOL_INPUT_BYTES) return strict;
  const bounded = boundJsonField(strict, MAX_TOOL_INPUT_FIELD_CHARS);
  const boundedSerialized = JSON.stringify(bounded);
  if (boundedSerialized.length <= MAX_TOOL_INPUT_BYTES) return bounded;
  return truncateHeadTail(boundedSerialized, MAX_TOOL_INPUT_BYTES);
}

export function boundToolError(raw: unknown): JsonValue {
  const strict = redactVaultSecretsInJson(toStrictJson(raw));
  const serialized = JSON.stringify(strict);
  if (serialized.length <= MAX_TOOL_ERROR_BYTES) return strict;
  if (typeof strict === "string") return truncateHeadTail(strict, MAX_TOOL_ERROR_BYTES);
  return truncateHeadTail(serialized, MAX_TOOL_ERROR_BYTES);
}

export function boundToolContentBlocks(raw: unknown[]): JsonValue[] {
  return raw.map((item) => {
    const strict = redactVaultSecretsInJson(toStrictJson(item));
    const rec = asRecord(strict);
    if (!rec) return strict;
    if (rec.type === "content") {
      const inner = asRecord(rec.content);
      if (
        inner &&
        inner.type === "text" &&
        typeof inner.text === "string" &&
        inner.text.length > MAX_TOOL_CONTENT_TEXT_CHARS
      ) {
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

/**
 * Bound both string and oversized object `rawOutput` through `ToolOutputSpool` so
 * massive structured results (e.g. Codex commandExecution snapshots) never bloat `LiveTurnDoc`.
 */
export function boundToolRawOutput(
  rawOutput: unknown,
  isGenerative: boolean,
  spool: ToolOutputSpool,
  turnId: string,
  callId: string,
): { value: JsonValue; overflow: DurableToolCall["outputOverflow"] } {
  if (typeof rawOutput === "string") {
    const scrubbed = redactVaultSecretsText(rawOutput);
    if (isGenerative) {
      return { value: scrubbed, overflow: null };
    }
    const snap = spool.channelFor(turnId, callId).setFull(scrubbed);
    return { value: snap.text, overflow: snap.overflow };
  }

  const strict = redactVaultSecretsInJson(toStrictJson(rawOutput));
  if (isGenerative) {
    return { value: strict, overflow: null };
  }

  const serialized = JSON.stringify(strict);
  if (serialized.length <= DEFAULT_TOOL_OUTPUT_MAX_BYTES) {
    return { value: strict, overflow: null };
  }

  const rec = asRecord(strict);
  const primaryKey = rec
    ? OUTPUT_TEXT_KEYS.find((k) => typeof rec[k] === "string" && (rec[k] as string).length > 1024)
    : undefined;
  if (rec && primaryKey) {
    const fullText = rec[primaryKey] as string;
    const snap = spool.channelFor(turnId, callId).setFull(fullText);
    const nextRec: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(rec as Record<string, JsonValue>)) {
      nextRec[k] = k === primaryKey ? snap.text : boundJsonField(v, MAX_TOOL_INPUT_FIELD_CHARS);
    }
    const nextSerialized = JSON.stringify(nextRec);
    if (nextSerialized.length <= DEFAULT_TOOL_OUTPUT_MAX_BYTES * 2) {
      return { value: nextRec, overflow: snap.overflow };
    }
    const compact: Record<string, JsonValue> = { [primaryKey]: snap.text };
    if (typeof rec.exitCode === "number") compact.exitCode = rec.exitCode;
    if (typeof rec.command === "string") compact.command = rec.command.slice(0, 512);
    return { value: compact, overflow: snap.overflow };
  }

  const snap = spool.channelFor(turnId, callId).setFull(serialized);
  const compact: Record<string, JsonValue> = { output: snap.text };
  if (rec && typeof rec.exitCode === "number") compact.exitCode = rec.exitCode;
  if (rec && typeof rec.command === "string") compact.command = rec.command.slice(0, 512);
  return { value: compact, overflow: snap.overflow };
}

export function parseRetryNoticeEvent(
  event: Extract<AcpSessionEvent, { type: "provider_notice" }>,
  now: number,
): { notice: DurableRetryNotice; hint: string; shouldResetPending: boolean } {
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

  const notice: DurableRetryNotice = {
    message: event.message,
    detail,
    attempt,
    maxAttempts,
    code,
    updatedAt: now,
  };
  return {
    notice,
    hint: formatRetryStatusHint(event.message, attempt, maxAttempts),
    shouldResetPending,
  };
}

export function parseContextUsageEvent(
  event: Extract<AcpSessionEvent, { type: "context_usage" }>,
): Partial<DurableUsage> {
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

  return {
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
    ...(event.cachedWriteTokens !== undefined
      ? { cachedWriteTokens: event.cachedWriteTokens }
      : {}),
    ...(event.costUsd !== undefined ? { costUsd: event.costUsd, currency: "USD" } : {}),
    ...(turnSpend ? { turnSpend } : {}),
  };
}

export function parseRawUsageUpdate(u: Record<string, unknown>): Partial<DurableUsage> {
  const costRec = asRecord(u.cost);
  const metaRec = asRecord(u._meta);
  return {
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
}
