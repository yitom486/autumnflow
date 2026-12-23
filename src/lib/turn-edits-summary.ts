import type { Message } from "./message-types";

export type Edit = { before: string; after: string } | { patch: string };
type Tools = NonNullable<Message["toolCalls"]>;

const record = (v: unknown) =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

export function relativeFile(file: string, cwd?: string | null): string {
  const prefix = cwd?.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  const name = file.replace(/\\/g, "/");
  return cwd && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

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
