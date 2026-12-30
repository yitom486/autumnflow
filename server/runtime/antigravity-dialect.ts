/**
 * Enhanced Google Antigravity (`antigravity-cli` / `agy`) ACP dialect adapter
 * plus reusable ACP meta-tool & edit-diff normalizers.
 *
 * Decorates `@yitom/acp-client`'s built-in `antigravityCliDialect` without
 * mutating `node_modules`:
 * - Normalizes Antigravity PascalCase tool inputs (`Path`, `TargetFile`,
 *   `AbsolutePath`, `StartLine`, `toolSummary`, `Target`/`Replacement`,
 *   `Edits`, `TargetContent`/`ReplacementContent`, `ReplacementChunks`,
 *   `Content`/`CodeContent`) into standard ACP `locations`, `kind`, and
 *   structured `content: [{ type: "diff", ... }]` blocks.
 * - Extracts live focus (`update_focus`, `task_boundary`), step checklists
 *   (`update_steps`, `todo_write` / `TodoWrite`), and proposed plan artifacts
 *   (`implementation_plan.md` / `ArtifactMetadata.RequestFeedback`) so the
 *   Durable projector and UI render first-class progress, plans, and per-file
 *   line counts.
 */
import * as path from "node:path";
import type { AcpSessionEvent } from "@yitom/acp-client";
import type { RuntimeDialectCapability } from "@yitom/acp-client/plugin";
import type { DurablePlanEntry } from "../../shared/durable-types";

export interface ExtractedMetaToolSignals {
  /** True when the tool is a pure meta-status/planning tool (`update_focus`, `update_steps`, `task_boundary`, `todo_write`). */
  isMetaTool: boolean;
  /** Live focus / phase summary text (e.g. from `update_focus` or `task_boundary.TaskStatus`). */
  focusSummary: string | null;
  /** True when `focusSummary` is a fallback derived from an in-progress plan step (must not overwrite an explicit focus). */
  focusSummaryIsFallback?: boolean;
  /** Normalized execution plan entries (e.g. from `update_steps` or `todo_write`). */
  planEntries: DurablePlanEntry[] | null;
  /** Structured goal update (e.g. from `task_boundary`). */
  goalUpdate:
    | { state: "set"; goal: Record<string, unknown> }
    | { state: "cleared" }
    | null;
  /** Proposed plan markdown (e.g. Antigravity artifact with `RequestFeedback: true`). */
  planProposed: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asSafeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeToolKey(rawName: string | null, rawTitle: string | null): string {
  const candidate = (rawName || rawTitle || "").trim().toLowerCase();
  return candidate
    .replace(/^default_api:/, "")
    .replace(/^functions\./, "")
    .replace(/^(?:mcp__)?studio[-_]ui(?:__|[:./])/, "")
    .replace(/^mcp__[^_]+__/, "")
    .replace(/[\s-]+/g, "_");
}

function firstStringField(rec: Record<string, unknown> | null, keys: readonly string[]): string | null {
  if (!rec) return null;
  for (const key of keys) {
    const val = asNonEmptyString(rec[key]);
    if (val) return val;
  }
  return null;
}

const PATH_KEYS = [
  "path",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "FilePath",
  "filePath",
  "file",
  "filename",
  "ArtifactPath",
  "DirectoryPath",
  "SearchPath",
  "dir",
  "directory",
] as const;

const LINE_KEYS = ["line", "StartLine", "startLine", "LineNumber", "lineNumber"] as const;

const EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "patch_file",
  "create_file",
  "edit",
  "write",
]);

const DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file", "unlink_file"]);

const READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "list_files",
  "read_resource",
  "list_resources",
  "read",
]);

const SEARCH_TOOL_NAMES = new Set([
  "grep_search",
  "find_by_name",
  "search_web",
  "read_url_content",
  "search_files",
  "find_files",
  "glob",
  "grep",
]);

const EXECUTE_TOOL_NAMES = new Set([
  "run_command",
  "execute_command",
  "command_status",
  "send_command_input",
  "manage_task",
  "bash",
  "shell",
  "terminal",
]);

const META_TOOL_NAMES = new Set([
  "update_focus",
  "update_steps",
  "update_plan",
  "report_focus",
  "report_steps",
  "task_boundary",
  "todo_write",
  "todowrite",
]);

export function isMetaStatusToolName(name?: string | null, title?: string | null): boolean {
  const key = normalizeToolKey(name ?? null, title ?? null);
  return META_TOOL_NAMES.has(key);
}

function normalizeStepStatus(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "done" || s === "completed" || s === "complete") return "completed";
  if (
    s === "in_progress" ||
    s === "in-progress" ||
    s === "inprogress" ||
    s === "running" ||
    s === "active"
  ) {
    return "in_progress";
  }
  if (s === "paused" || s === "interrupted") return "paused";
  if (s === "skipped" || s === "cancelled" || s === "canceled" || s === "failed") {
    return "cancelled";
  }
  return "pending";
}

function parseStepsInput(rawInput: Record<string, unknown>): DurablePlanEntry[] | null {
  const list = Array.isArray(rawInput.steps)
    ? rawInput.steps
    : Array.isArray(rawInput.plan)
      ? rawInput.plan
      : Array.isArray(rawInput.todos)
        ? rawInput.todos
        : Array.isArray(rawInput.items)
          ? rawInput.items
          : null;
  if (!list) return null;
  const entries: DurablePlanEntry[] = [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const content =
      asNonEmptyString(rec.title) ??
      asNonEmptyString(rec.step) ??
      asNonEmptyString(rec.content) ??
      asNonEmptyString(rec.text) ??
      asNonEmptyString(rec.task);
    if (!content) continue;
    entries.push({
      content,
      priority: asNonEmptyString(rec.priority),
      status: normalizeStepStatus(rec.status),
    });
  }
  return entries.length > 0 ? entries : null;
}

/**
 * Extract structured focus / plan / goal / proposed-plan signals from a
 * `tool_call` or `tool_call_update` payload (works for Antigravity and generic ACP).
 */
export function extractMetaToolSignals(
  update: Record<string, unknown>,
): ExtractedMetaToolSignals {
  const meta = asRecord(update._meta);
  const rawName = asNonEmptyString(update.name) ?? asNonEmptyString(meta?.toolName);
  const rawTitle = asNonEmptyString(update.title);
  const key = normalizeToolKey(rawName, rawTitle);
  const rawInput = asRecord(update.rawInput);
  const status = typeof update.status === "string" ? update.status.trim().toLowerCase() : "";

  const result: ExtractedMetaToolSignals = {
    isMetaTool: META_TOOL_NAMES.has(key),
    focusSummary: null,
    planEntries: null,
    goalUpdate: null,
    planProposed: null,
  };

  if (key === "update_focus" || key === "report_focus") {
    result.focusSummary =
      firstStringField(rawInput, ["focus", "summary", "status", "message"]) ??
      asNonEmptyString(meta?.autumnflowFocus) ??
      (rawTitle && normalizeToolKey(null, rawTitle) !== key ? rawTitle : null);
    return result;
  }

  if (
    key === "update_steps" ||
    key === "update_plan" ||
    key === "report_steps" ||
    key === "todo_write" ||
    key === "todowrite"
  ) {
    if (rawInput) {
      result.planEntries = parseStepsInput(rawInput);
    }
    if (result.planEntries) {
      const inProgress = result.planEntries.find((e) => e.status === "in_progress");
      if (inProgress) {
        result.focusSummary = inProgress.content;
        result.focusSummaryIsFallback = true;
      }
    }
    return result;
  }

  if (key === "task_boundary") {
    if (rawInput) {
      const taskName = typeof rawInput.TaskName === "string" ? rawInput.TaskName.trim() : null;
      const taskStatus = firstStringField(rawInput, ["TaskStatus", "taskStatus", "status"]);
      const taskSummary = firstStringField(rawInput, ["TaskSummary", "taskSummary", "summary"]);
      const mode = firstStringField(rawInput, ["Mode", "mode"]);
      if (taskStatus) {
        result.focusSummary = taskStatus;
      } else if (taskName) {
        result.focusSummary = taskName;
      }
      if (taskName === "") {
        result.goalUpdate = { state: "cleared" };
      } else if (taskName) {
        result.goalUpdate = {
          state: "set",
          goal: {
            title: taskName,
            ...(taskSummary ? { summary: taskSummary } : {}),
            ...(taskStatus ? { status: taskStatus } : {}),
            ...(mode ? { mode } : {}),
          },
        };
      }
    }
    return result;
  }

  // Plan artifact written via `write_file` / `write_to_file` (e.g. implementation_plan.md
  // or explicit `ArtifactMetadata.RequestFeedback === true`).
  if (
    (key === "write_file" || key === "write_to_file") &&
    rawInput &&
    (status === "completed" || status === "done" || status === "")
  ) {
    const filePath = firstStringField(rawInput, PATH_KEYS);
    const artifactMeta = asRecord(rawInput.ArtifactMetadata);
    const requestsFeedback = artifactMeta?.RequestFeedback === true;
    const isPlanFile = Boolean(filePath && /(?:^|[\\/])implementation_plan\.md$/i.test(filePath));
    const content = firstStringField(rawInput, ["Content", "CodeContent", "content"]);
    if (content && (requestsFeedback || isPlanFile)) {
      result.planProposed = content;
    }
  }

  return result;
}

/**
 * Synthesize standard ACP `diff` content blocks from Antigravity / generic edit
 * tool `rawInput` when the upstream runtime did not attach `content[type="diff"]`.
 */
export function synthesizeEditDiffBlocks(
  toolKey: string,
  rawInput: Record<string, unknown> | null,
  resolvedPath: string | null,
): Array<{ type: "diff"; path: string; oldText: string | null; newText: string }> {
  if (!rawInput || !resolvedPath) return [];
  const blocks: Array<{ type: "diff"; path: string; oldText: string | null; newText: string }> = [];

  if (toolKey === "edit_file" || toolKey === "edit") {
    if (Array.isArray(rawInput.Edits)) {
      for (const item of rawInput.Edits) {
        const rec = asRecord(item);
        if (!rec) continue;
        if (typeof rec.Target === "string" && typeof rec.Replacement === "string") {
          blocks.push({
            type: "diff",
            path: resolvedPath,
            oldText: rec.Target,
            newText: rec.Replacement,
          });
        }
      }
      return blocks;
    }
    const oldText =
      typeof rawInput.Target === "string"
        ? rawInput.Target
        : typeof rawInput.old_string === "string"
          ? rawInput.old_string
          : typeof rawInput.oldText === "string"
            ? rawInput.oldText
            : null;
    const newText =
      typeof rawInput.Replacement === "string"
        ? rawInput.Replacement
        : typeof rawInput.new_string === "string"
          ? rawInput.new_string
          : typeof rawInput.newText === "string"
            ? rawInput.newText
            : null;
    if (oldText !== null && newText !== null) {
      blocks.push({ type: "diff", path: resolvedPath, oldText, newText });
    }
    return blocks;
  }

  if (toolKey === "replace_file_content") {
    if (
      typeof rawInput.TargetContent === "string" &&
      typeof rawInput.ReplacementContent === "string"
    ) {
      blocks.push({
        type: "diff",
        path: resolvedPath,
        oldText: rawInput.TargetContent,
        newText: rawInput.ReplacementContent,
      });
    }
    return blocks;
  }

  if (toolKey === "multi_replace_file_content") {
    if (Array.isArray(rawInput.ReplacementChunks)) {
      for (const item of rawInput.ReplacementChunks) {
        const rec = asRecord(item);
        if (!rec) continue;
        if (
          typeof rec.TargetContent === "string" &&
          typeof rec.ReplacementContent === "string"
        ) {
          blocks.push({
            type: "diff",
            path: resolvedPath,
            oldText: rec.TargetContent,
            newText: rec.ReplacementContent,
          });
        }
      }
    }
    return blocks;
  }

  if (toolKey === "write_file" || toolKey === "write_to_file" || toolKey === "create_file" || toolKey === "write") {
    const content =
      typeof rawInput.Content === "string"
        ? rawInput.Content
        : typeof rawInput.CodeContent === "string"
          ? rawInput.CodeContent
          : typeof rawInput.content === "string"
            ? rawInput.content
            : null;
    if (content !== null) {
      blocks.push({
        type: "diff",
        path: resolvedPath,
        oldText: null,
        newText: content,
      });
    }
    return blocks;
  }

  return blocks;
}

function isGenericTitle(title: string | null, toolKey: string): boolean {
  if (!title) return true;
  const norm = normalizeToolKey(null, title);
  if (norm === toolKey || norm === "tool_call" || norm === "工具调用") return true;
  return /^(?:call_|tc-\d+-|tool-\d+)/i.test(title);
}

function friendlyBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  return path.posix.basename(normalized) || filePath;
}

function normalizeAntigravityExtendedToolCall(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const meta = asRecord(update._meta);
  const rawName = asNonEmptyString(update.name) ?? asNonEmptyString(meta?.toolName);
  const rawTitle = asNonEmptyString(update.title);
  const toolKey = normalizeToolKey(rawName, rawTitle);
  const rawInput = asRecord(update.rawInput);
  const existingLocations = Array.isArray(update.locations) ? update.locations : [];
  const existingContent = Array.isArray(update.content) ? update.content : [];
  const currentKind = asNonEmptyString(update.kind)?.toLowerCase() ?? null;

  let changed = false;
  let nextInput = rawInput;
  let nextLocations = existingLocations;
  let nextContent = existingContent;
  let nextKind = currentKind;
  let nextTitle = rawTitle;

  const resolvedPath = firstStringField(rawInput, PATH_KEYS);
  if (resolvedPath) {
    if (rawInput && typeof rawInput.path !== "string") {
      nextInput = { ...rawInput, path: resolvedPath };
      changed = true;
    }
    if (existingLocations.length === 0) {
      let line: number | null = null;
      for (const lineKey of LINE_KEYS) {
        const v = asSafeInt(rawInput?.[lineKey]);
        if (v !== null) {
          line = v;
          break;
        }
      }
      nextLocations = [{ path: resolvedPath, ...(line !== null ? { line } : {}) }];
      changed = true;
    }
  }

  if (!currentKind || currentKind === "other") {
    if (EDIT_TOOL_NAMES.has(toolKey)) {
      nextKind = "edit";
      changed = true;
    } else if (DELETE_TOOL_NAMES.has(toolKey)) {
      nextKind = "delete";
      changed = true;
    } else if (READ_TOOL_NAMES.has(toolKey)) {
      nextKind = "read";
      changed = true;
    } else if (SEARCH_TOOL_NAMES.has(toolKey)) {
      nextKind = "search";
      changed = true;
    } else if (EXECUTE_TOOL_NAMES.has(toolKey)) {
      nextKind = "execute";
      changed = true;
    } else if (META_TOOL_NAMES.has(toolKey)) {
      nextKind = "think";
      changed = true;
    }
  }

  const hasDiffBlock = existingContent.some((entry) => asRecord(entry)?.type === "diff");
  if (!hasDiffBlock && EDIT_TOOL_NAMES.has(toolKey)) {
    const synthesized = synthesizeEditDiffBlocks(toolKey, rawInput, resolvedPath);
    if (synthesized.length > 0) {
      nextContent = [...existingContent, ...synthesized];
      changed = true;
    }
  }

  if (isGenericTitle(rawTitle, toolKey)) {
    if (toolKey === "update_focus" || toolKey === "report_focus") {
      const focus = firstStringField(rawInput, ["focus", "summary", "status"]);
      if (focus) {
        nextTitle = focus;
        changed = true;
      }
    } else if (
      toolKey === "update_steps" ||
      toolKey === "update_plan" ||
      toolKey === "report_steps" ||
      toolKey === "todo_write" ||
      toolKey === "todowrite"
    ) {
      const steps = rawInput ? parseStepsInput(rawInput) : null;
      nextTitle = steps ? `更新执行计划（${steps.length} 步）` : "更新执行计划";
      changed = true;
    } else if (toolKey === "task_boundary") {
      const taskLabel = firstStringField(rawInput, ["TaskStatus", "TaskName"]);
      if (taskLabel) {
        nextTitle = taskLabel;
        changed = true;
      }
    } else if (toolKey === "run_command" || toolKey === "execute_command") {
      const summary = firstStringField(rawInput, ["toolSummary", "Description", "description"]);
      if (summary) {
        nextTitle = summary;
        changed = true;
      }
    } else if (resolvedPath) {
      const base = friendlyBaseName(resolvedPath);
      if (EDIT_TOOL_NAMES.has(toolKey)) {
        nextTitle = toolKey.startsWith("write") ? `写入 ${base}` : `编辑 ${base}`;
        changed = true;
      } else if (READ_TOOL_NAMES.has(toolKey)) {
        nextTitle = `读取 ${base}`;
        changed = true;
      }
    }
  }

  if (!changed) return undefined;
  return {
    ...update,
    ...(nextInput !== rawInput ? { rawInput: nextInput } : {}),
    ...(nextLocations !== existingLocations ? { locations: nextLocations } : {}),
    ...(nextContent !== existingContent ? { content: nextContent } : {}),
    ...(nextKind !== currentKind && nextKind ? { kind: nextKind } : {}),
    ...(nextTitle !== rawTitle && nextTitle ? { title: nextTitle } : {}),
  };
}

/**
 * Wrap `@yitom/acp-client`'s built-in `antigravityCliDialect` with complete
 * Antigravity tool normalization, diff block synthesis, and focus/plan/goal extraction.
 */
export function createEnhancedAntigravityDialect(
  baseDialect?: RuntimeDialectCapability,
): RuntimeDialectCapability {
  return {
    ...baseDialect,
    normalizeToolCallUpdate(update) {
      const baseNormalized = baseDialect?.normalizeToolCallUpdate?.(update);
      const effective = baseNormalized ?? update;
      const extended = normalizeAntigravityExtendedToolCall(effective);
      return extended ?? baseNormalized;
    },
    transformSessionUpdate(context) {
      const baseResult = baseDialect?.transformSessionUpdate?.(context);
      const update = asRecord(context.raw.update);
      if (!update) return baseResult;

      const sessionUpdate = asNonEmptyString(update.sessionUpdate);
      const extraEvents: AcpSessionEvent[] = [];
      const baseEventFields = context.isReplay
        ? { sessionId: context.sessionId, raw: context.raw, isReplay: true as const }
        : { sessionId: context.sessionId, raw: context.raw };

      if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
        const signals = extractMetaToolSignals(update);
        if (signals.goalUpdate) {
          extraEvents.push({
            ...baseEventFields,
            type: "thread_goal",
            ...(signals.goalUpdate.state === "set"
              ? { state: "set", goal: signals.goalUpdate.goal }
              : { state: "cleared" }),
          });
        }
        if (signals.planProposed) {
          extraEvents.push({
            ...baseEventFields,
            type: "plan_proposed",
            text: signals.planProposed,
          });
        }
      }

      if (extraEvents.length === 0) return baseResult;
      return {
        ...(baseResult?.suppressDefault ? { suppressDefault: true } : {}),
        events: [...(baseResult?.events ?? []), ...extraEvents],
      };
    },
  };
}
