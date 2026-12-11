import React, { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileOutput, Loader2 } from "lucide-react";
import type { ToolCallContent } from "@agentclientprotocol/sdk";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationView } from "../../../shared/contracts";
import { withChordRef } from "@/lib/chord-client";
import { useStudioStore } from "@/stores/useStudioStore";
import { fetchTerminalOutput } from "@/lib/universal-api";
import { AcpContentBlocks } from "./AcpSessionArtifacts";
import type { ToolOutputOverflow } from "../../../shared/durable-types";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function TerminalContent({ terminalId }: { terminalId: string }) {
  const agentId = useStudioStore((s) => s.activeAgentId);
  const sessionId = useStudioStore((s) => s.sessionId);
  const result = useQuery({
    queryKey: ["acp-terminal", agentId, sessionId, terminalId],
    queryFn: () => fetchTerminalOutput(agentId, { sessionId: sessionId!, terminalId }),
    enabled: !!sessionId,
    retry: false,
    refetchInterval: (query) => (query.state.error || query.state.data?.exitStatus ? false : 1000),
  });
  return (
    <div className="rounded-md border border-border bg-muted/30 p-2 space-y-1">
      <p className="text-xs text-muted-foreground">
        终端输出{result.data?.exitStatus && ` · 退出码 ${result.data.exitStatus.exitCode ?? "—"}`}
      </p>
      {result.isPending ? (
        <p role="status" className="text-xs">正在读取…</p>
      ) : result.error ? (
        <p className="text-xs text-muted-foreground">终端已释放或暂不可用</p>
      ) : (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs select-text">
          {result.data?.output}
          {result.data?.truncated ? "\n…输出已截断" : ""}
        </pre>
      )}
    </div>
  );
}

/**
 * On-demand spilled tool output reader backed by `ToolOutputSpool` (`OutputBuffer`)
 * via Chord `ConversationView.readToolOutput`.
 */
export function SpilledOutputViewer({ overflow }: { overflow: ToolOutputOverflow }) {
  const conversationId = useStudioStore((s) => s.activeConversationId);
  const [chunks, setChunks] = useState<string[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);

  const loadSlice = async (offset: number) => {
    if (!conversationId) return;
    setLoading(true);
    setError(null);
    try {
      const slice = await withChordRef(
        ConversationView,
        { conversationId },
        (ref) => ref.readToolOutput({ path: overflow.path, offset, limit: 64 * 1024 }, BACKGROUND_CONTEXT),
      );
      setChunks((prev) => (offset === 0 ? [slice.text] : [...prev, slice.text]));
      setNextOffset(slice.nextOffset);
      setOpened(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取完整输出失败");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-md border border-border/70 bg-muted/20 p-2 space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <FileOutput className="w-3.5 h-3.5 shrink-0" />
          <span>
            实时窗口已省略前 {formatBytes(overflow.droppedBytes)}（共 {formatBytes(overflow.totalBytes)}）
          </span>
        </span>
        {!opened ? (
          <button
            type="button"
            disabled={loading || !conversationId}
            onClick={() => void loadSlice(0)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-card border border-border text-foreground hover:bg-muted transition-colors disabled:opacity-50"
          >
            {loading && <Loader2 className="w-3 h-3 animate-spin" />}
            <span>按需查看完整日志</span>
          </button>
        ) : nextOffset !== null ? (
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSlice(nextOffset)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-card border border-border text-foreground hover:bg-muted transition-colors disabled:opacity-50"
          >
            {loading && <Loader2 className="w-3 h-3 animate-spin" />}
            <span>继续加载更多（{formatBytes(nextOffset)} / {formatBytes(overflow.totalBytes)}）</span>
          </button>
        ) : (
          <span className="text-[11px] text-muted-foreground">已全部加载</span>
        )}
      </div>
      {error && <p role="alert" className="text-destructive text-[11px]">{error}</p>}
      {opened && (
        <pre className="max-h-72 overflow-auto overscroll-contain rounded border border-border/60 bg-background/80 p-2 font-mono text-[11px] text-foreground whitespace-pre-wrap break-words select-text">
          <code>{chunks.join("")}</code>
        </pre>
      )}
    </div>
  );
}

export function AcpToolContents({
  content,
  outputOverflow,
}: {
  content?: ToolCallContent[];
  outputOverflow?: ToolOutputOverflow | null;
}) {
  return (
    <div className="space-y-2">
      {content?.map((part, index) => {
        switch (part.type) {
          case "content":
            return <AcpContentBlocks key={index} blocks={[part.content]} />;
          case "terminal":
            return <TerminalContent key={index} terminalId={part.terminalId} />;
          case "diff":
            return (
              <details key={index} open className="rounded-md border border-border p-2 text-xs">
                <summary className="cursor-pointer break-all font-medium">{part.path}</summary>
                <div className="mt-2 grid gap-2 md:grid-cols-2">
                  <div>
                    <p className="text-muted-foreground">修改前</p>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words select-text">
                      {part.oldText ?? "（新建文件）"}
                    </pre>
                  </div>
                  <div>
                    <p className="text-muted-foreground">修改后</p>
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words select-text">
                      {part.newText}
                    </pre>
                  </div>
                </div>
              </details>
            );
        }
      })}
      {outputOverflow && <SpilledOutputViewer overflow={outputOverflow} />}
    </div>
  );
}
