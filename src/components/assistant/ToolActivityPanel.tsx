import React, { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  ChevronDown,
  FileDiff,
  FileText,
  Globe,
  Loader2,
  ScrollText,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { useScrollLock } from "@assistant-ui/react";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  ToolResult,
  ToolResultOutput,
  type ToolResultKind,
  type ToolResultStatus,
} from "@/components/agents/tool-result";
import type { AgentCodeLanguage } from "@/components/agents/agent-code";
import { AcpStandaloneMarkdown } from "@/components/assistant/AcpMarkdown";
import { AcpToolContents } from "@/components/assistant/AcpToolContents";
import {
  DiffButton,
  LiveElapsed,
  type WidgetTool,
} from "@/components/assistant/AcpToolWidgets";
import {
  extractExitCode,
  extractFileFromTool,
  fmtElapsed,
  isToolActive,
  resolveToolDisplayTitle,
  resolveWidgetKey,
  strField,
  TOOL_ACTIVITY_LABELS,
  toolCommand,
  toolPath,
  toolText,
  type ToolActivityState,
} from "@/components/assistant/tool-widget-utils";
import { countTextDiffLines, countUnifiedDiffLines } from "@/lib/turn-edits-summary";
import { useStudioStore } from "@/stores/useStudioStore";
import { cn } from "@/lib/utils";

const GROUP_ANIMATION_DURATION = 200;
const CARD_ANIMATION_DURATION = 180;
/**
 * Default render window for long agent turns (e.g. 300+ tool calls):
 * mount only the latest N cards unless the user explicitly expands all.
 */
export const DEFAULT_VISIBLE_TOOL_CARDS = 30;

type SemanticToolCategory =
  | "execute"
  | "edit"
  | "read"
  | "search"
  | "fetch"
  | "subagent"
  | "other";

const CATEGORY_META: Record<
  SemanticToolCategory,
  { icon: React.ComponentType<{ className?: string }>; label: string }
> = {
  execute: { icon: Terminal, label: "终端" },
  edit: { icon: FileDiff, label: "改动" },
  read: { icon: FileText, label: "读取" },
  search: { icon: Search, label: "检索" },
  fetch: { icon: Globe, label: "请求" },
  subagent: { icon: Bot, label: "子代理" },
  other: { icon: Wrench, label: "工具" },
};

function resolveCategory(tc: WidgetTool, widgetKey: string | null): SemanticToolCategory {
  if (widgetKey === "terminal") return "execute";
  if (widgetKey === "file-edit") return "edit";
  if (widgetKey === "file-read") return "read";
  if (widgetKey === "search") return "search";
  const hint = `${tc.kind || ""} ${tc.name || ""} ${tc.title || ""}`.toLowerCase();
  if (/\b(fetch|web|http|url|browse)\b/.test(hint)) return "fetch";
  if (/\b(subagent|agent|delegate|spawn)\b/.test(hint)) return "subagent";
  return "other";
}

function readUnknownField(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return undefined;
  return (obj as Record<string, unknown>)[key];
}

function looksLikeUnifiedDiff(text: string): boolean {
  if (!text) return false;
  return (
    /(?:^|\n)@@ -\d+/.test(text) ||
    (/(?:^|\n)--- /.test(text) && /(?:^|\n)\+\+\+ /.test(text))
  );
}

function computeDiffStats(
  tc: WidgetTool,
  output: string,
): { additions: number; deletions: number } | null {
  let additions = 0;
  let deletions = 0;

  if (Array.isArray(tc.content)) {
    for (const block of tc.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "diff") {
        const stats = countTextDiffLines(
          typeof block.oldText === "string" ? block.oldText : null,
          typeof block.newText === "string" ? block.newText : "",
        );
        additions += stats.additions;
        deletions += stats.deletions;
      }
    }
  }

  if (additions === 0 && deletions === 0 && looksLikeUnifiedDiff(output)) {
    const stats = countUnifiedDiffLines(output);
    additions += stats.additions;
    deletions += stats.deletions;
  }

  if (additions === 0 && deletions === 0) return null;
  return { additions, deletions };
}

/** Synthesize a concise, human-readable semantic label for active tool calls when no explicit `focusSummary` is emitted. */
export function synthesizeActiveToolsLabel(activeTools: readonly WidgetTool[]): string | null {
  if (activeTools.length === 0) return null;
  if (activeTools.length === 1) {
    const tool = activeTools[0]!;
    const widgetKey = resolveWidgetKey(tool);
    const category = resolveCategory(tool, widgetKey);
    const displayTitle = resolveToolDisplayTitle(tool);
    const file = widgetKey === "terminal" ? null : extractFileFromTool(displayTitle) || toolPath(tool);
    const base = file ? file.replace(/\\/g, "/").split("/").pop() || file : null;
    if (category === "edit" && base) return `正在编辑 ${base}`;
    if (category === "read" && base) return `正在读取 ${base}`;
    if (category === "search") return `正在检索代码…`;
    if (category === "execute") {
      const summary = strField(tool.rawInput, ["toolSummary", "Description", "description"]);
      if (summary) return summary;
      const cmd = toolCommand(tool);
      if (cmd) {
        const stripped = stripShellWrapper(cmd);
        return `正在执行 ${stripped.length > 48 ? `${stripped.slice(0, 46)}…` : stripped}`;
      }
      return "正在执行命令…";
    }
    return `正在调用 ${displayTitle}…`;
  }

  const counts = new Map<SemanticToolCategory, number>();
  for (const tool of activeTools) {
    const cat = resolveCategory(tool, resolveWidgetKey(tool));
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([cat, n]) => `${CATEGORY_META[cat].label} ${n}`);
  return `并行执行 ${activeTools.length} 项操作（${parts.join(" · ")}）`;
}

export function stripShellWrapper(raw: string): string {
  const firstLine = raw.trim().split("\n")[0]?.trim() ?? "";
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-zA-Z]*c\s+([\s\S]+)$/.exec(firstLine);
  if (!match) return firstLine;
  const inner = match[1].trim();
  if (
    inner.length >= 2 &&
    ((inner.startsWith('"') && inner.endsWith('"')) ||
      (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    return inner.slice(1, -1).trim();
  }
  return inner.replace(/^['"]/, "").trim();
}

const CompactDiffBlock: React.FC<{ diff: string }> = memo(({ diff }) => {
  const lines = useMemo(() => diff.split("\n"), [diff]);
  return (
    <div
      data-slot="af-tool-diff"
      className="max-h-56 overflow-auto overscroll-contain rounded-md border border-border/70 bg-background/80 font-mono text-[11px] leading-relaxed select-text"
    >
      <div className="min-w-fit py-1">
        {lines.map((line, i) => {
          const isHunk = line.startsWith("@@");
          const isAdd = !line.startsWith("+++") && line.startsWith("+");
          const isDel = !line.startsWith("---") && line.startsWith("-");
          return (
            <div
              key={i}
              className={cn(
                "px-2.5 whitespace-pre",
                isHunk && "bg-primary/10 text-primary font-medium py-0.5",
                isAdd && "bg-success/12 text-success",
                isDel && "bg-destructive/12 text-destructive",
                !isHunk && !isAdd && !isDel && "text-muted-foreground",
              )}
            >
              {line || " "}
            </div>
          );
        })}
      </div>
    </div>
  );
});

CompactDiffBlock.displayName = "CompactDiffBlock";

/** Long high-risk commands are capped at 10 lines until the user expands them. */
export function CommandPreview({ command }: { command: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = command.split("\n");
  const shown = expanded ? command : lines.slice(0, 10).join("\n");
  const truncated = lines.length > 10;

  return (
    <div className="border-b border-border/60 bg-background/70 px-2.5 py-1.5 text-foreground/90">
      <pre className="max-h-52 overflow-auto overscroll-contain whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed">
        <span className="select-none text-muted-foreground">$ </span>
        {shown}
        {!expanded && truncated ? "\n…" : ""}
      </pre>
      {truncated && (
        <button
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="mt-1 text-[10px] font-sans font-medium text-muted-foreground transition-colors hover:text-foreground cursor-pointer"
        >
          {expanded ? "收起命令" : `展开全部（${lines.length} 行）`}
        </button>
      )}
    </div>
  );
}

function detectToolOutputLanguage(text: string, isTerminal: boolean): AgentCodeLanguage {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // fall through
    }
  }
  return isTerminal ? "bash" : "text";
}

const CompactTerminalBlock: React.FC<{
  toolName: string;
  title: string;
  kind: ToolResultKind;
  status: ToolResultStatus;
  meta?: string;
  isNoMatch?: boolean;
  command?: string;
  output?: string;
  err?: string;
  isError?: boolean;
}> = memo(({ toolName, title, kind, status, meta, isNoMatch, command, output, err, isError }) => {
  const trimmedOutput = useMemo(() => {
    if (!output) return "";
    if (command && output.startsWith(`$ ${command}`)) {
      return output.slice(command.length + 2).trim();
    }
    return output;
  }, [command, output]);

  const copyPayload = useMemo(() => {
    const parts: string[] = [];
    if (command) parts.push(`$ ${command}`);
    if (trimmedOutput) parts.push(trimmedOutput);
    if (err) parts.push(err);
    return parts.join("\n\n");
  }, [command, trimmedOutput, err]);

  const outputLang = useMemo(
    () => detectToolOutputLanguage(trimmedOutput, kind === "terminal"),
    [trimmedOutput, kind],
  );

  return (
    <div data-slot="af-tool-terminal" className="select-text">
      <ToolResult
        tool={toolName}
        title={title}
        kind={kind}
        status={status}
        meta={meta}
        defaultOpen={true}
        collapseOnComplete={false}
        maxHeight={220}
        copyText={copyPayload || undefined}
        labels={{
          running: "运行中",
          success: isNoMatch ? "无匹配" : "已完成",
          error: "失败",
          cancelled: "已取消",
          copy: "复制输出",
          copied: "已复制",
          retry: "重试",
        }}
        className={cn(isError && "rounded-2xl ring-1 ring-destructive/30")}
      >
        <div className="space-y-2">
          {command && <CommandPreview command={command} />}
          {trimmedOutput && (
            <ToolResultOutput
              language={outputLang}
              className={cn(isError && !err && "text-destructive")}
            >
              {trimmedOutput}
            </ToolResultOutput>
          )}
          {err && (
            <div className="rounded-lg border border-destructive/35 bg-destructive/5 p-2">
              <div className="mb-1 text-[10px] font-sans font-medium text-destructive">
                错误输出
              </div>
              <ToolResultOutput language="text" className="text-destructive">
                {err}
              </ToolResultOutput>
            </div>
          )}
        </div>
      </ToolResult>
    </div>
  );
});

CompactTerminalBlock.displayName = "CompactTerminalBlock";

interface ToolActivityCardProps {
  tool: WidgetTool;
  state: ToolActivityState;
}

const ToolActivityCard: React.FC<ToolActivityCardProps> = memo(({ tool, state }) => {
  const cardRef = useRef<HTMLDivElement>(null);
  const lockScroll = useScrollLock(cardRef, CARD_ANIMATION_DURATION);
  const [open, setOpen] = useState(false);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      lockScroll();
      setOpen(nextOpen);
    },
    [lockScroll],
  );

  const displayTitle = resolveToolDisplayTitle(tool);
  const widgetKey = resolveWidgetKey(tool);
  const category = resolveCategory(tool, widgetKey);
  const cmd = toolCommand(tool);
  const isTerminal = widgetKey === "terminal";
  const targetFile = isTerminal ? null : extractFileFromTool(displayTitle) || toolPath(tool);
  const isFileTool = !isTerminal && (widgetKey === "file-edit" || widgetKey === "file-read" || Boolean(targetFile));

  const rawOutputField =
    tool.rawOutput !== undefined && tool.rawOutput !== null
      ? tool.rawOutput
      : (readUnknownField(tool, "output") ?? readUnknownField(tool, "result"));
  const rawErrorField =
    tool.rawError !== undefined && tool.rawError !== null
      ? tool.rawError
      : readUnknownField(tool, "error");
  const hasOutputField =
    typeof rawOutputField === "string"
      ? rawOutputField.trim().length > 0
      : rawOutputField !== undefined && rawOutputField !== null;
  const hasErrorField =
    typeof rawErrorField === "string"
      ? rawErrorField.trim().length > 0
      : rawErrorField !== undefined && rawErrorField !== null;

  // Heavy stringification & diff scanning only run when needed:
  // - closed non-edit cards never stringify megabytes of rawOutput/rawError;
  // - edit/diff cards compute compact +/- badges without stringifying unrelated payloads.
  const output = useMemo(() => {
    if (!open && category !== "edit") return "";
    return toolText(rawOutputField);
  }, [open, category, rawOutputField]);
  const err = useMemo(() => {
    if (!open) return "";
    return toolText(rawErrorField);
  }, [open, rawErrorField]);
  const exitCode = extractExitCode(tool);
  const diffStats = useMemo(() => {
    const hasDiffBlock = Array.isArray(tool.content) && tool.content.some((b) => b && typeof b === "object" && b.type === "diff");
    if (!hasDiffBlock && category !== "edit" && !open) return null;
    return computeDiffStats(tool, output);
  }, [tool, output, category, open]);
  const isUnifiedDiff = useMemo(() => (open ? looksLikeUnifiedDiff(output) : false), [open, output]);

  const strippedCmd = isTerminal && cmd ? stripShellWrapper(cmd) : "";
  const cleanTitle =
    isFileTool && targetFile
      ? targetFile
      : strippedCmd
        ? strippedCmd.length > 88
          ? `${strippedCmd.slice(0, 85)}…`
          : strippedCmd
        : displayTitle.length > 88
          ? `${displayTitle.slice(0, 85)}…`
          : displayTitle;

  const isRunning = state === "running";
  const isApproval = state === "approval";
  const isCancelled = state === "cancelled";
  const isNoMatch = state === "no_match";
  const isFailed =
    !isNoMatch &&
    (state === "failed" || (exitCode !== undefined && exitCode !== 0 && !isCancelled));

  const { icon: CategoryIcon, label: categoryLabel } = CATEGORY_META[category];
  const Icon = isRunning
    ? Loader2
    : isApproval
      ? AlertCircle
      : isFailed && !isCancelled
        ? XCircle
        : CategoryIcon;

  const hasBody = Boolean(
    hasOutputField ||
      hasErrorField ||
      tool.outputOverflow ||
      (tool.content && tool.content.length > 0) ||
      (isTerminal && cmd) ||
      isToolActive(tool.status) ||
      isFailed,
  );

  const shortId = tool.id
    ? tool.id.length > 12
      ? `${tool.id.slice(0, 8)}…`
      : tool.id
    : null;

  const openInTerminal = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!cmd) return;
    const st = useStudioStore.getState();
    const toolCwd =
      strField(tool.rawInput, ["cwd", "workdir", "workDir", "dir", "directory"]) || null;
    st.setTerminalOpen(true, {
      cwd: toolCwd,
      command: strField(tool.rawInput, ["CommandLine", "command", "cmd", "script", "code"]) ?? cmd,
    });
  };

  const statusTone = isFailed
    ? "text-destructive"
    : isApproval
      ? "text-warning"
      : isRunning
        ? "text-signal"
        : "text-muted-foreground";

  const rightControls = (
    <div
      className="ml-auto flex shrink-0 items-center gap-2"
      onClick={(e) => e.stopPropagation()}
    >
      {isTerminal && cmd && (
        <button
          type="button"
          onClick={openInTerminal}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-sans text-muted-foreground opacity-0 transition-opacity group-hover/af-tool-card:opacity-100 focus-visible:opacity-100 hover:bg-accent hover:text-foreground shrink-0 cursor-pointer"
          title="在终端中打开（只填入、不自动执行）"
        >
          <Terminal className="size-3" />
          <span className="sr-only lg:not-sr-only">终端打开</span>
        </button>
      )}
      {diffStats && (
        <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] leading-none tabular-nums">
          {diffStats.additions > 0 && (
            <span className="text-success">+{diffStats.additions}</span>
          )}
          {diffStats.deletions > 0 && (
            <span className="text-destructive">-{diffStats.deletions}</span>
          )}
        </span>
      )}
      {isFileTool && targetFile && <DiffButton file={targetFile} />}
      {category === "execute" && exitCode !== undefined && (
        <span
          className={cn(
            "shrink-0 font-mono text-[10.5px] leading-none tabular-nums",
            exitCode === 0
              ? "text-muted-foreground/55"
              : isNoMatch
                ? "text-muted-foreground/70"
                : "rounded-full bg-destructive/10 px-1.5 py-0.5 text-[10px] text-destructive",
          )}
          title={isNoMatch ? "查询或探测命令未命中（POSIX exit 1，非执行异常）" : undefined}
        >
          exit {exitCode}
        </span>
      )}
      {state !== "completed" && (
        <span className={cn("shrink-0 text-[11px] whitespace-nowrap font-medium", statusTone)}>
          {TOOL_ACTIVITY_LABELS[state]}
        </span>
      )}
      {tool.startedAt != null && (
        <span className="w-10 shrink-0 text-right text-muted-foreground/65">
          <LiveElapsed startedAt={tool.startedAt} completedAt={tool.completedAt} />
        </span>
      )}
    </div>
  );

  const leftSummary = (
    <>
      <Icon
        className={cn(
          "size-3.5 shrink-0",
          isRunning &&
            "animate-spin text-signal [animation-duration:0.7s] motion-reduce:animate-none",
          isApproval && "text-warning animate-pulse motion-reduce:animate-none",
          !isRunning && !isApproval && isFailed && !isCancelled && "text-destructive",
          !isRunning && !isApproval && (!isFailed || isCancelled) && "text-muted-foreground/70",
        )}
      />
      <span className="shrink-0 text-[11px] font-medium text-muted-foreground/70">
        {categoryLabel}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-left font-mono text-[11.5px] text-foreground/85",
          isCancelled && "line-through text-muted-foreground",
          isRunning && "shimmer shimmer-speed-140 motion-reduce:animate-none",
        )}
        title={
          [targetFile || cmd || displayTitle, tool.id ? `ID: ${tool.id}` : ""]
            .filter(Boolean)
            .join(" · ")
        }
      >
        {cleanTitle}
      </span>
    </>
  );

  if (!hasBody) {
    return (
      <div
        data-slot="af-tool-card"
        data-tool-status={state}
        className="group/af-tool-card flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-3 py-0.5 text-xs"
      >
        {leftSummary}
        {rightControls}
        <span aria-hidden="true" className="w-4 shrink-0" />
      </div>
    );
  }

  return (
    <CollapsibleRoot
      ref={cardRef}
      data-slot="af-tool-card"
      data-tool-status={state}
      open={open}
      onOpenChange={handleOpenChange}
      className="group/af-tool-card w-full min-w-0 transition-colors"
      style={{ "--animation-duration": `${CARD_ANIMATION_DURATION}ms` } as React.CSSProperties}
    >
      <div className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-3 py-0.5 hover:bg-foreground/[0.04] transition-colors">
        <CollapsibleTrigger className="group/trigger flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left cursor-pointer outline-none active:scale-[0.995] transition-transform">
          {leftSummary}
        </CollapsibleTrigger>
        {rightControls}
        <button
          type="button"
          aria-label={open ? "收起工具详情" : "展开工具详情"}
          aria-expanded={open}
          onClick={() => handleOpenChange(!open)}
          className="flex w-4 h-5 shrink-0 items-center justify-center text-muted-foreground/60 hover:text-foreground cursor-pointer outline-none"
        >
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 transition-transform duration-180 ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
              open ? "rotate-0" : "-rotate-90",
            )}
          />
        </button>
      </div>

      <CollapsibleContent className="relative overflow-hidden text-xs outline-none data-closed:animate-collapsible-up data-open:animate-collapsible-down motion-reduce:animate-none">
        {open && (
          <div className="flex flex-col gap-1.5 pl-9 pr-3 pt-1 pb-2.5">
            {shortId && (
              <div className="text-[10px] font-mono text-muted-foreground select-all">
                call_id: {tool.id}
              </div>
            )}
            <AcpToolContents content={tool.content} outputOverflow={tool.outputOverflow} />
            {isUnifiedDiff ? (
              <CompactDiffBlock diff={output} />
            ) : isTerminal ? (
              <CompactTerminalBlock
                toolName={tool.name || "terminal"}
                title={cmd ? "终端执行" : displayTitle}
                kind="terminal"
                status={isRunning ? "running" : isCancelled ? "cancelled" : isFailed ? "error" : "success"}
                meta={exitCode !== undefined ? `exit ${exitCode}` : undefined}
                isNoMatch={isNoMatch}
                command={cmd}
                output={output}
                err={err}
                isError={isFailed && !isCancelled}
              />
            ) : output || err ? (
              <CompactTerminalBlock
                toolName={tool.name || categoryLabel}
                title={category === "fetch" ? "请求响应" : "工具输出"}
                kind={category === "fetch" ? "request" : "custom"}
                status={isRunning ? "running" : isCancelled ? "cancelled" : isFailed ? "error" : "success"}
                isNoMatch={isNoMatch}
                output={output}
                err={err}
                isError={isFailed && !isCancelled}
              />
            ) : null}
          </div>
        )}
      </CollapsibleContent>
    </CollapsibleRoot>
  );
});

ToolActivityCard.displayName = "ToolActivityCard";

export interface ToolActivityPanelProps {
  messageId: string;
  tools: WidgetTool[];
  toolStates: ToolActivityState[];
  toolSummary: string;
  progress?: string | null;
  /** High-level live/settled phase summary (e.g. from Antigravity `update_focus` / `task_boundary`). */
  focusSummary?: string | null;
  /** When true (focus summary or step plan is active), keep the raw tool list collapsed by default while running so the UI stays calm. */
  hasStructuredOverview?: boolean;
  startedAt?: number;
  completedAt?: number;
  running: boolean;
  liveLabel: string;
  /** Optional persisted manual disclosure choice (`undefined` = auto-open while working, collapse on complete). */
  userOpen?: boolean;
  onUserOpenChange?: (open: boolean) => void;
  className?: string;
}

/**
 * Dedicated 120fps Tool Activity & Progress Group (completely separated from ReasoningPanel):
 * - Smooth 200ms `cubic-bezier(0.32, 0.72, 0, 1)` Base UI collapsible + `useScrollLock`.
 * - 40ms staggered entrance for child tool cards.
 * - Top 2px GPU-composited shimmer bar + spinning `0.7s` loader + `shimmer` live label while running.
 */
export const ToolActivityPanel: React.FC<ToolActivityPanelProps> = memo(
  ({
    messageId,
    tools,
    toolStates,
    toolSummary,
    progress,
    focusSummary,
    hasStructuredOverview = false,
    startedAt,
    completedAt,
    running,
    liveLabel,
    userOpen,
    onUserOpenChange,
    className,
  }) => {
    const groupRef = useRef<HTMLDivElement>(null);
    const lockScroll = useScrollLock(groupRef, GROUP_ANIMATION_DURATION);
    const [localUserOpen, setLocalUserOpen] = useState<boolean | undefined>(undefined);
    const [progressExpanded, setProgressExpanded] = useState(false);
    const [showAllTools, setShowAllTools] = useState(false);

    const effectiveUserOpen = userOpen !== undefined ? userOpen : localUserOpen;
    const isOpen = effectiveUserOpen ?? (running && !hasStructuredOverview);
    const hiddenToolCount =
      !showAllTools && tools.length > DEFAULT_VISIBLE_TOOL_CARDS
        ? tools.length - DEFAULT_VISIBLE_TOOL_CARDS
        : 0;
    const visibleTools = hiddenToolCount > 0 ? tools.slice(hiddenToolCount) : tools;

    const handleOpenChange = useCallback(
      (nextOpen: boolean) => {
        lockScroll();
        setLocalUserOpen(nextOpen);
        onUserOpenChange?.(nextOpen);
      },
      [lockScroll, onUserOpenChange],
    );

    const hasProgress = Boolean(progress && progress.trim().length > 0);
    const hasTools = tools.length > 0;
    const visualState = running ? "working" : isOpen ? "open" : "closed";

    return (
      <CollapsibleRoot
        ref={groupRef}
        data-slot="tool-group-root"
        data-state={visualState}
        open={isOpen}
        onOpenChange={handleOpenChange}
        className={cn(
          "group/tool-group-root relative w-full overflow-hidden rounded-xl border border-border/50 bg-muted/20 transition-colors",
          className,
        )}
        style={{ "--animation-duration": `${GROUP_ANIMATION_DURATION}ms` } as React.CSSProperties}
      >
        {running && (
          <div
            aria-hidden="true"
            className="af-shimmer-bar pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-signal/15"
          />
        )}

        <CollapsibleTrigger
          data-slot="tool-group-trigger"
          className="group/trigger flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:text-foreground active:scale-[0.995] cursor-pointer outline-none"
        >
          {running ? (
            <Loader2
              data-slot="tool-group-trigger-loader"
              className="size-3.5 shrink-0 animate-spin text-signal [animation-duration:0.7s] motion-reduce:animate-none"
            />
          ) : hasTools ? (
            <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ScrollText className="size-3.5 shrink-0 text-muted-foreground" />
          )}

          {running ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span
                data-slot="tool-group-live-label"
                className="min-w-0 truncate font-medium text-foreground shimmer shimmer-speed-140 motion-reduce:animate-none"
                title={liveLabel}
              >
                {liveLabel}
              </span>
              {toolSummary && (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {toolSummary}
                </span>
              )}
              {startedAt != null && (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                  <LiveElapsed startedAt={startedAt} completedAt={completedAt} />
                </span>
              )}
            </div>
          ) : hasTools ? (
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span
                data-slot="tool-group-settled-label"
                className="min-w-0 truncate font-medium text-foreground"
                title={focusSummary || "工作记录"}
              >
                {focusSummary || "工作记录"}
              </span>
              {toolSummary && (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {toolSummary}
                </span>
              )}
              {startedAt != null && completedAt != null && completedAt > startedAt && (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground/75">
                  {fmtElapsed(completedAt - startedAt)}
                </span>
              )}
              {hasProgress && (
                <span className="font-mono text-[10px] text-muted-foreground">
                  · 阶段推进记录 (已收拢)
                </span>
              )}
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span
                data-slot="tool-group-settled-label"
                className="min-w-0 truncate font-medium text-foreground"
                title={focusSummary || "阶段推进记录"}
              >
                {focusSummary || "阶段推进记录"}
              </span>
              {hasProgress && (
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  ({progress!.trim().length} 字 · (已收拢))
                </span>
              )}
            </div>
          )}

          <ChevronDown
            data-slot="tool-group-trigger-chevron"
            className="ml-auto w-4 size-3.5 shrink-0 -rotate-90 text-muted-foreground transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] group-aria-expanded/trigger:rotate-0 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>

        <CollapsibleContent
          data-slot="tool-group-content"
          className={cn(
            "relative overflow-hidden outline-none",
            "group/collapsible-content ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none",
            "data-closed:animate-collapsible-up",
            "data-open:animate-collapsible-down",
            "data-closed:pointer-events-none",
          )}
        >
          {isOpen && (
            <div
              className={cn(
                "max-h-80 overflow-y-auto overscroll-contain border-t border-border/40 py-1 flex flex-col gap-px",
                "[&>*]:animate-in [&>*]:fade-in-0 [&>*]:slide-in-from-top-1 [&>*]:duration-200 [&>*]:ease-[cubic-bezier(0.32,0.72,0,1)]",
                "[&>*]:motion-reduce:animate-none",
                "[&>*:nth-child(2)]:[animation-delay:40ms]",
                "[&>*:nth-child(3)]:[animation-delay:80ms]",
                "[&>*:nth-child(4)]:[animation-delay:120ms]",
                "[&>*:nth-child(n+5)]:[animation-delay:160ms]",
              )}
            >
              {hasProgress && (
                <div
                  key={`${messageId}-progress`}
                  className="mx-3 my-0.5 rounded-lg border border-border/60 bg-muted/25 px-2.5 py-1.5"
                >
                  {hasTools ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setProgressExpanded((v) => !v)}
                        className="flex w-full items-center gap-2 text-left text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                      >
                        <ScrollText className="size-3.5 shrink-0" />
                        <span className="font-medium text-foreground/90">阶段推进记录</span>
                        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                          ({progress!.trim().length} 字 · {running ? "正在推进…" : "(已收拢)"})
                        </span>
                        <ChevronDown
                          className={cn(
                            "ml-auto size-3.5 shrink-0 -rotate-90 transition-transform duration-200",
                            progressExpanded && "rotate-0",
                          )}
                        />
                      </button>
                      {progressExpanded && (
                        <div className="mt-1.5 max-h-52 overflow-y-auto overscroll-contain border-t border-border/50 pt-1.5 text-xs text-muted-foreground">
                          <AcpStandaloneMarkdown content={progress!} />
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="max-h-56 overflow-y-auto overscroll-contain text-xs text-muted-foreground">
                      <AcpStandaloneMarkdown content={progress!} />
                    </div>
                  )}
                </div>
              )}

              {hiddenToolCount > 0 && (
                <div className="px-3 py-1">
                  <button
                    type="button"
                    data-slot="tool-group-show-earlier"
                    onClick={() => setShowAllTools(true)}
                    className="w-full rounded-md border border-dashed border-border/70 bg-muted/25 px-2.5 py-1 text-[11px] font-mono text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors cursor-pointer"
                  >
                    展开更早的 {hiddenToolCount} 项工具调用（共 {tools.length} 项）
                  </button>
                </div>
              )}

              {visibleTools.map((tc, index) => {
                const realIndex = hiddenToolCount + index;
                return (
                  <ToolActivityCard
                    key={tc.id || `tc-${realIndex}`}
                    tool={tc}
                    state={toolStates[realIndex] ?? "unknown"}
                  />
                );
              })}
            </div>
          )}
        </CollapsibleContent>
      </CollapsibleRoot>
    );
  },
);

ToolActivityPanel.displayName = "ToolActivityPanel";
