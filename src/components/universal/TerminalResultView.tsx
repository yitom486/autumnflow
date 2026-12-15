import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { TerminalResult } from "../../../shared/terminal-context";
import { stageTerminalContext } from "@/lib/terminal-attachments";

export function resultSummary(result: TerminalResult) {
  const duration = result.durationMs < 1000 ? result.durationMs + " ms" : (result.durationMs / 1000).toFixed(1) + " s";
  return [result.error || (result.exitCode == null ? "未知退出码" : "退出 " + result.exitCode), duration,
    result.truncated && "已截断"].filter(Boolean).join(" · ");
}

interface Props {
  result: TerminalResult;
  owner: number;
  shell: string;
  label: string;
  shared: boolean;
  onShare?: (enabled: boolean) => void;
  onAttach: () => void;
}

// Key this component by result ID. A new result closes the preview so an
// in-progress click can never grant access to text the user hasn't seen.
export function TerminalResultView({ result, owner, shell, label, shared, onShare, onAttach }: Props) {
  const [open, setOpen] = useState(false);
  const summary = resultSummary(result);
  const attach = () => {
    const text = [
      new Date(result.completedAt).toISOString() + " · " + summary,
      result.truncated ? "仅保留末尾输出" : "终端输出",
      result.output || "（无输出）",
    ].join("\n");
    if (stageTerminalContext(owner, { title: label + " · " + summary, shell, text })) {
      setOpen(false);
      onAttach();
    }
  };

  return (
    <>
      <Button
        size="xs" variant="ghost" aria-label="查看最近执行结果" title={summary + " · 查看结果并加入对话"}
        className={result.error || result.exitCode !== 0 ? "text-warning" : "text-success"}
        onClick={() => setOpen(true)}
      >
        {shared && "共享中 · "}{summary}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="grid-cols-1 sm:max-w-2xl">
          <DialogTitle className="truncate pr-6">{label} · 最近执行结果</DialogTitle>
          <DialogDescription>
            {new Date(result.completedAt).toLocaleTimeString()} · {summary}
            {result.truncated && "，仅显示末尾输出"}
          </DialogDescription>
          <pre className="max-h-[45dvh] select-text overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs">
            {result.output || "（无输出）"}
          </pre>
          <p className="text-xs text-muted-foreground">
            请检查输出中的敏感信息。加入对话后仍可移除。
            {onShare && "授权后，本会话智能体可立即读取这一次结果。下次命令完成或断开连接时授权失效。"}
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            {onShare && (
              <Button size="sm" variant="outline" aria-pressed={shared} onClick={() => onShare(!shared)}>
                {shared ? "撤销本次授权" : "允许 AI 读取本次结果"}
              </Button>
            )}
            <Button size="sm" onClick={attach}>结果加入对话</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
