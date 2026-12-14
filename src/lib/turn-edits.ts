import { applyPatch, parsePatch, reversePatch, createTwoFilesPatch } from "diff";
import type { Message } from "./message-types";
import { fsRead, fsWrite } from "./fs-api";
import { isDirty, useWorkbenchStore } from "@/stores/useWorkbenchStore";

type Edit = { before: string; after: string } | { patch: string };
type Tools = NonNullable<Message["toolCalls"]>;
const record = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
export function turnEdits(tools: Tools, cwd?: string | null) {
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
      for (const block of blocks)
        if (typeof block.oldText === "string" && typeof block.newText === "string")
          add(block.path, { before: block.oldText, after: block.newText });
      continue;
    }
    const item = record(tool.rawInput);
    const changes = record(tool.rawOutput).changes ?? item.changes;
    if (Array.isArray(changes))
      for (const entry of changes) {
        const change = record(entry);
        if (typeof change.diff === "string" && record(change.kind).type === "update")
          add(change.path, { patch: change.diff });
      }
  }
  return edits;
}

export function relativeFile(file: string, cwd?: string | null) {
  const prefix = cwd?.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  const name = file.replace(/\\/g, "/");
  return cwd && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

// Only reverse edits attested by the agent's recorded diff. No Git-wide fallback.
export function originalText(current: string, edits: Edit[]) {
  let next = current;
  for (const edit of [...edits].reverse()) {
    if ("before" in edit) {
      if (next !== edit.after) throw new Error("文件内容已变化，无法安全撤销。");
      next = edit.before;
    } else {
      const patches = parsePatch(edit.patch);
      const patch = patches[0];
      if (patches.length !== 1 || !patch?.hunks.length) throw new Error("没有可验证的补丁");
      // Reject offset matches (jsdiff otherwise scans nearby lines).
      const lines = next.replace(/\r\n/g, "\n").split("\n");
      for (const h of patch.hunks) {
        const expected = h.lines
          .filter((l) => l.startsWith("+") || l.startsWith(" "))
          .map((l) => l.slice(1).replace(/\r$/, ""));
        if (!expected.length || expected.some((l, i) => lines[h.newStart - 1 + i] !== l))
          throw new Error("修改位置或上下文已变化，无法安全撤销。");
      }
      const reversed = applyPatch(next, reversePatch(patch));
      if (reversed === false || applyPatch(reversed, patch) !== next) throw new Error("补丁校验失败");
      next = reversed;
    }
  }
  if (next === current) throw new Error("没有可验证的本轮修改");
  return next;
}

export async function previewTurnEdit(cwd: string, file: string, edits: Edit[]) {
  const current = await fsRead(cwd, file);
  if (current.text.includes("\uFFFD") || current.text.includes("\0")) throw new Error("无法验证文本编码");
  const before = originalText(current.text, edits);
  const unified = createTwoFilesPatch(file, file, before, current.text, undefined, undefined, { timeout: 500 });
  if (!unified) throw new Error("差异过大，请手动审查");
  return { before, after: current.text, unified, mtime: current.mtimeMs };
}

export async function undoTurnEdit(cwd: string, file: string, preview: Awaited<ReturnType<typeof previewTurnEdit>>) {
  const latest = await fsRead(cwd, file);
  if (
    latest.mtimeMs !== preview.mtime ||
    latest.text !== preview.after ||
    useWorkbenchStore.getState().tabs.some((t) => t.path === file && isDirty(t))
  )
    throw new Error("文件已变化或编辑器有未保存的内容，已取消撤销。");
  return fsWrite(cwd, file, preview.before, preview.mtime);
}
