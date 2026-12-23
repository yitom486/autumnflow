import { applyPatch, parsePatch, reversePatch, createTwoFilesPatch } from "diff";
import { fsRead, fsWrite } from "./fs-api";
import { isDirty, useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { relativeFile, turnEdits, type Edit } from "./turn-edits-summary";

export { relativeFile, turnEdits, type Edit };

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
