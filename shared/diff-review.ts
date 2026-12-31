/**
 * Pure data structures and prompt formatter for Diff Inline Review Comments
 * collected inside `GitChangesModal` and sent back to the active Agent.
 */

export interface DiffReviewComment {
  id: string;
  file: string;
  scope: "working" | "staged";
  hunkLabel: string | null;
  snippet: string | null;
  comment: string;
  createdAt: number;
}

/**
 * Format collected multi-file code review comments into a structured,
 * actionable prompt for the active coding agent.
 */
export function formatDiffReviewPrompt(comments: readonly DiffReviewComment[]): string {
  if (comments.length === 0) return "";
  const grouped = new Map<string, DiffReviewComment[]>();
  for (const item of comments) {
    const list = grouped.get(item.file) ?? [];
    list.push(item);
    grouped.set(item.file, list);
  }

  const lines: string[] = [
    `请根据以下 ${comments.length} 条代码变更审查批注（涉及 ${grouped.size} 个文件）逐项修改对应代码，改完后简要汇报每条批注的处理结果：`,
  ];

  let idx = 1;
  for (const [file, items] of grouped.entries()) {
    lines.push("", `### 文件：\`${file}\``);
    for (const item of items) {
      const loc = item.hunkLabel ? `（${item.hunkLabel}）` : "";
      lines.push(`${idx}. ${loc}${item.comment.trim()}`);
      if (item.snippet?.trim()) {
        lines.push("```diff", item.snippet.trim().slice(0, 600), "```");
      }
      idx += 1;
    }
  }

  return lines.join("\n");
}
