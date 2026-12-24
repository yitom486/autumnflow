import { diffLines } from "diff";
import type { Message } from "./message-types";
import { isFileEditTool, toolPath } from "@/components/assistant/tool-widget-utils";

export type Edit = { before: string; after: string } | { patch: string };
type Tools = NonNullable<Message["toolCalls"]>;

export interface TurnFileChangeSummary {
  path: string;
  status: "added" | "modified" | "deleted";
  /** Precomputed line counts from tool diff blocks / edit inputs / unified diffs, or null if unavailable. */
  additions: number | null;
  deletions: number | null;
  /** Inline diff blocks captured directly from tool calls (usable for immediate preview & fallback). */
  inlineDiffs: Array<{ oldText: string | null; newText: string }>;
  /** Unified diff patches captured directly from tool calls (e.g. Codex `changes[].diff`). */
  unifiedPatches: string[];
  /** Number of edit tool calls touching this file in the turn. */
  editCount: number;
}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function countNonEmptyLines(text: string): number {
  const norm = normalizeLineEndings(text);
  if (!norm) return 0;
  const trimmed = norm.endsWith("\n") ? norm.slice(0, -1) : norm;
  if (!trimmed) return 1;
  return trimmed.split("\n").length;
}

/** Accurate line-level additions/deletions using Myers diff (`diffLines`). */
export function countTextDiffLines(
  oldText: string | null | undefined,
  newText: string | null | undefined,
): { additions: number; deletions: number } {
  const after = typeof newText === "string" ? normalizeLineEndings(newText) : "";
  if (oldText == null) {
    return { additions: countNonEmptyLines(after), deletions: 0 };
  }
  const before = normalizeLineEndings(oldText);
  if (before === after) return { additions: 0, deletions: 0 };
  if (!before) return { additions: countNonEmptyLines(after), deletions: 0 };
  if (!after) return { additions: 0, deletions: countNonEmptyLines(before) };

  let additions = 0;
  let deletions = 0;
  for (const part of diffLines(before, after)) {
    const count = part.count ?? countNonEmptyLines(part.value);
    if (part.added) additions += count;
    else if (part.removed) deletions += count;
  }
  return { additions, deletions };
}

/** Accurate line-level additions/deletions from a unified diff string. */
export function countUnifiedDiffLines(unified: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of normalizeLineEndings(unified).split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

export function relativeFile(file: string, cwd?: string | null): string {
  const name = file.replace(/\\/g, "/");
  if (!cwd) return name;
  const prefix = cwd.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  if (name.startsWith(prefix)) return name.slice(prefix.length);
  // Windows drive-letter case insensitivity (e.g. `D:/repo/a.ts` vs `d:/repo`)
  if (/^[a-zA-Z]:\//.test(prefix) && name.toLowerCase().startsWith(prefix.toLowerCase())) {
    return name.slice(prefix.length);
  }
  return name;
}

/** Extract verifiable full-file / unified-patch edits for safe turn-scoped undo. */
export function turnEdits(tools: Tools, cwd?: string | null): Map<string, Edit[]> {
  const edits = new Map<string, Edit[]>();
  const add = (file: unknown, edit: Edit) => {
    if (typeof file !== "string" || !file) return;
    const path = relativeFile(file, cwd);
    const list = edits.get(path) ?? [];
    list.push(edit);
    edits.set(path, list);
  };
  for (const tool of tools) {
    if (tool.status !== "completed") continue;
    const blocks = tool.content?.filter((c) => c.type === "diff") ?? [];
    if (blocks.length) {
      for (const block of blocks) {
        if (typeof block.oldText === "string" && typeof block.newText === "string") {
          add(block.path, { before: block.oldText, after: block.newText });
        }
      }
      continue;
    }
    const item = record(tool.rawInput);
    const changes = record(tool.rawOutput).changes ?? item.changes;
    if (Array.isArray(changes)) {
      for (const entry of changes) {
        const change = record(entry);
        if (typeof change.diff === "string" && record(change.kind).type === "update") {
          add(change.path, { patch: change.diff });
        }
      }
    }
  }
  return edits;
}

function extractFallbackInputDiffs(
  tool: Tools[number],
): Array<{ oldText: string | null; newText: string }> {
  const input = record(tool.rawInput);
  const out: Array<{ oldText: string | null; newText: string }> = [];

  if (Array.isArray(input.Edits)) {
    for (const entry of input.Edits) {
      const rec = record(entry);
      if (typeof rec.Target === "string" && typeof rec.Replacement === "string") {
        out.push({ oldText: rec.Target, newText: rec.Replacement });
      }
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(input.ReplacementChunks)) {
    for (const entry of input.ReplacementChunks) {
      const rec = record(entry);
      if (typeof rec.TargetContent === "string" && typeof rec.ReplacementContent === "string") {
        out.push({ oldText: rec.TargetContent, newText: rec.ReplacementContent });
      }
    }
    if (out.length > 0) return out;
  }

  const oldStr =
    typeof input.Target === "string"
      ? input.Target
      : typeof input.TargetContent === "string"
        ? input.TargetContent
        : typeof input.old_string === "string"
          ? input.old_string
          : typeof input.oldText === "string"
            ? input.oldText
            : null;
  const newStr =
    typeof input.Replacement === "string"
      ? input.Replacement
      : typeof input.ReplacementContent === "string"
        ? input.ReplacementContent
        : typeof input.new_string === "string"
          ? input.new_string
          : typeof input.newText === "string"
            ? input.newText
            : null;
  if (oldStr !== null && newStr !== null) {
    out.push({ oldText: oldStr, newText: newStr });
    return out;
  }

  const writeContent =
    typeof input.Content === "string"
      ? input.Content
      : typeof input.CodeContent === "string"
        ? input.CodeContent
        : typeof input.content === "string"
          ? input.content
          : null;
  if (writeContent !== null) {
    out.push({ oldText: null, newText: writeContent });
  }
  return out;
}

/**
 * Summarize every file modified in a turn across all ACP & Antigravity tool formats,
 * with precomputed line additions/deletions so the UI can display per-file `+N -M`
 * badges immediately (both live and settled) without requiring a click first.
 */
export function summarizeTurnFileChanges(
  tools: Tools,
  cwd?: string | null,
): TurnFileChangeSummary[] {
  const byPath = new Map<string, TurnFileChangeSummary>();

  const ensure = (
    rawPath: string,
    defaultStatus: TurnFileChangeSummary["status"] = "modified",
  ): TurnFileChangeSummary | null => {
    const rel = relativeFile(rawPath.trim(), cwd);
    if (!rel) return null;
    let entry = byPath.get(rel);
    if (!entry) {
      entry = {
        path: rel,
        status: defaultStatus,
        additions: null,
        deletions: null,
        inlineDiffs: [],
        unifiedPatches: [],
        editCount: 0,
      };
      byPath.set(rel, entry);
    }
    return entry;
  };

  const addCounts = (entry: TurnFileChangeSummary, additions: number, deletions: number) => {
    entry.additions = (entry.additions ?? 0) + additions;
    entry.deletions = (entry.deletions ?? 0) + deletions;
  };

  for (const tool of tools) {
    if (tool.status === "failed" || tool.status === "cancelled") continue;

    // 1. Standard ACP `diff` content blocks (including those synthesized by antigravity-dialect)
    const diffBlocks = tool.content?.filter((c) => c.type === "diff") ?? [];
    if (diffBlocks.length > 0) {
      const touched = new Set<string>();
      for (const block of diffBlocks) {
        const blockPath = typeof block.path === "string" && block.path ? block.path : toolPath(tool);
        if (!blockPath) continue;
        const entry = ensure(blockPath, block.oldText == null ? "added" : "modified");
        if (!entry) continue;
        if (!touched.has(entry.path)) {
          entry.editCount += 1;
          touched.add(entry.path);
        }
        const newText = typeof block.newText === "string" ? block.newText : "";
        const oldText = typeof block.oldText === "string" ? block.oldText : null;
        entry.inlineDiffs.push({ oldText, newText });
        const stats = countTextDiffLines(oldText, newText);
        addCounts(entry, stats.additions, stats.deletions);
      }
      continue;
    }

    // 2. Codex-style `changes[]` array in rawOutput or rawInput
    const inputRec = record(tool.rawInput);
    const outputRec = record(tool.rawOutput);
    const changes = outputRec.changes ?? inputRec.changes;
    if (Array.isArray(changes) && changes.length > 0) {
      const touched = new Set<string>();
      for (const item of changes) {
        const change = record(item);
        const changePath = typeof change.path === "string" ? change.path : "";
        if (!changePath) continue;
        const kindType = String(record(change.kind).type ?? "").toLowerCase();
        const status: TurnFileChangeSummary["status"] =
          kindType === "add" || kindType === "create"
            ? "added"
            : kindType === "delete" || kindType === "remove"
              ? "deleted"
              : "modified";
        const entry = ensure(changePath, status);
        if (!entry) continue;
        if (!touched.has(entry.path)) {
          entry.editCount += 1;
          touched.add(entry.path);
        }
        if (typeof change.diff === "string" && change.diff.trim()) {
          entry.unifiedPatches.push(change.diff);
          const stats = countUnifiedDiffLines(change.diff);
          addCounts(entry, stats.additions, stats.deletions);
        }
      }
      continue;
    }

    // 3. Any other edit/write/delete tool call
    if (!isFileEditTool(tool)) continue;
    const target = toolPath(tool);
    if (!target) continue;
    const isDelete = (tool.kind || "").toLowerCase() === "delete" || /^(?:delete|remove)_file$/i.test(tool.name || "");
    const fallbackDiffs = isDelete ? [] : extractFallbackInputDiffs(tool);
    const isCreate = fallbackDiffs.length > 0 && fallbackDiffs.every((d) => d.oldText === null);
    const entry = ensure(target, isDelete ? "deleted" : isCreate ? "added" : "modified");
    if (!entry) continue;
    entry.editCount += 1;

    for (const d of fallbackDiffs) {
      entry.inlineDiffs.push(d);
      const stats = countTextDiffLines(d.oldText, d.newText);
      addCounts(entry, stats.additions, stats.deletions);
    }

    // Also inspect string unified diff inside rawOutput if no input diff was available
    if (fallbackDiffs.length === 0 && typeof tool.rawOutput === "string") {
      if (/(?:^|\n)@@ -\d+/.test(tool.rawOutput)) {
        entry.unifiedPatches.push(tool.rawOutput);
        const stats = countUnifiedDiffLines(tool.rawOutput);
        addCounts(entry, stats.additions, stats.deletions);
      }
    }
  }

  return [...byPath.values()];
}
