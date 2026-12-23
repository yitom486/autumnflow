import React from "react";
import {
  ChevronDown,
  ChevronUp,
  Download,
  Folder,
  Maximize2,
  Minimize2,
  Plus,
  Power,
  RefreshCw,
  Search,
  Square,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { TerminalResult } from "../../../shared/terminal-context";
import { TerminalResultView } from "./TerminalResultView";
import type { TerminalMode } from "./terminal-drawer-utils";

export interface TerminalTitleBarProps {
  compact: boolean;
  maximized: boolean;
  docked: boolean;
  dragging: boolean;
  label?: string;
  shellLabel: string;
  wslDistro: string | null;
  mode: TerminalMode;
  restricted: boolean;
  hasCwd: boolean;
  shellCwd?: string;
  activeCwd: string;
  isOpen: boolean;
  result?: TerminalResult;
  owner: number;
  resultShared: boolean;
  shareable: boolean;
  shareWith?: number;
  ptyDead: boolean;
  running: boolean;
  ending: boolean;
  searchOpen: boolean;
  onStartMove: (e: React.PointerEvent) => void;
  onShareResult: (enabled: boolean) => void;
  onAttachResult: () => void;
  onStatus?: () => void;
  onOpenGit?: () => void;
  onReturn?: () => void;
  onDock?: () => void;
  onReconnect: () => void;
  onStop: () => void;
  onKillPty: () => void;
  onNewWindow?: () => void;
  onToggleSearch: () => void;
  onExport: () => void;
  onClear: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export const TerminalTitleBar: React.FC<TerminalTitleBarProps> = ({
  compact,
  maximized,
  docked,
  dragging,
  label,
  shellLabel,
  wslDistro,
  mode,
  restricted,
  hasCwd,
  shellCwd,
  activeCwd,
  isOpen,
  result,
  owner,
  resultShared,
  shareable,
  shareWith,
  ptyDead,
  running,
  ending,
  searchOpen,
  onStartMove,
  onShareResult,
  onAttachResult,
  onStatus,
  onOpenGit,
  onReturn,
  onDock,
  onReconnect,
  onStop,
  onKillPty,
  onNewWindow,
  onToggleSearch,
  onExport,
  onClear,
  onToggleMaximize,
  onClose,
}) => (
  <div
    className={`${compact ? "h-7 w-full px-1" : "h-8 px-2 border-b border-border"} gap-1 overflow-x-auto flex items-center justify-between text-xs bg-card select-none shrink-0 ${maximized || docked ? "" : dragging ? "cursor-grabbing touch-none" : "cursor-move touch-none"}`}
    onPointerDown={(e) => {
      if ((e.target as HTMLElement).closest("button")) return;
      if (!docked) onStartMove(e);
    }}
  >
    <div className="flex min-w-10 flex-1 items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
      {!compact && <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />}
      {!compact && <span className="max-w-24 truncate">终端{label ? ` ${label}` : ""}</span>}
      {shellLabel && !wslDistro ? (
        <span
          className="hidden font-mono text-[10px] px-1.5 py-0.5 rounded border text-muted-foreground border-border bg-transparent max-w-[130px] truncate @[560px]:block"
          title={`实际 shell：${shellLabel}`}
        >
          {shellLabel}
        </span>
      ) : null}
      {/* 传输模式徽标：诚实展示当前是真 shell 还是回落 */}
      <span
        className={`font-mono text-[10px] px-1.5 py-0.5 rounded border ${
          mode === "pty"
            ? "text-muted-foreground border-border bg-transparent"
            : mode === "oneshot"
              ? "text-warning border-warning/40 bg-warning/10"
              : "text-muted-foreground border-border/60 bg-muted/40"
        }`}
        title={
          mode === "pty"
            ? "真 PTY 交互 shell"
            : mode === "oneshot"
              ? "单次执行回落（真 PTY 不可用）"
              : "正在探测真 PTY…"
        }
      >
        {mode === "pty" ? "PTY" : mode === "oneshot" ? "单次" : "…"}
      </span>
      {restricted && (
        <span
          className="text-xs text-warning"
          title="当前进程继承了 NoNewPrivs 限制，sudo 无法提权。需要管理员权限时请使用系统终端。"
        >
          提权受限
        </span>
      )}
      {wslDistro ? (
        <span
          className="font-mono text-[10px] px-1.5 py-0.5 rounded border text-muted-foreground border-border bg-transparent"
          title={`WSL 发行版 ${wslDistro}：终端/git 经 wsl.exe 执行，文件直读 \\\\wsl$`}
        >
          WSL · {wslDistro}
        </span>
      ) : null}
      <div className="hidden @[520px]:flex min-w-16 items-center gap-1 text-[11px] text-muted-foreground font-mono px-1 max-w-[300px] truncate">
        <Folder className="w-3 h-3 shrink-0" />
        <span
          className="truncate"
          title={
            hasCwd
              ? (shellCwd ? "当前目录 · " + shellCwd + "\n启动目录 · " : "启动目录 · ") + activeCwd
              : "未选择工作目录，按 Ctrl+O 选择"
          }
        >
          {shellCwd || (hasCwd ? "启动目录 · " + activeCwd : "未选择工作目录（Ctrl+O 选择）")}
        </span>
      </div>
    </div>

    <div className="ml-auto flex shrink-0 items-center gap-0.5 text-muted-foreground">
      {result && isOpen && (
        <TerminalResultView
          key={result.id}
          result={result}
          label={label || "终端"}
          shell={mode === "oneshot" ? "单次执行" : shellLabel}
          owner={owner}
          shared={resultShared}
          onShare={shareable && shareWith ? onShareResult : undefined}
          onAttach={onAttachResult}
        />
      )}
      {onStatus && (
        <Button size="xs" variant="ghost" onClick={onStatus}>
          终端状态
        </Button>
      )}
      {onOpenGit && (
        <Button size="xs" variant="ghost" onClick={onOpenGit} aria-label="查看终端目录的 Git 变更">
          Git
        </Button>
      )}
      {onReturn && (
        <Button size="xs" variant="outline" onClick={onReturn}>
          返回当前项目
        </Button>
      )}
      {!docked && onDock && (
        <Button size="xs" variant="ghost" onClick={onDock}>
          停靠
        </Button>
      )}
      {ptyDead && mode === "pty" && (
        <Button
          size="sm"
          variant="ghost"
          onClick={onReconnect}
          className="h-6 px-1.5 text-[11px] gap-1 text-primary hover:text-primary"
          title="重连：3 分钟内续接原会话（含 shell 状态），超期或已退出则新建"
        >
          <RefreshCw className="w-3 h-3" />
          <span className="hidden @[780px]:inline">重连</span>
        </Button>
      )}
      {(running || (mode === "pty" && !ptyDead)) && (
        <Button
          size="sm"
          variant="ghost"
          onClick={onStop}
          className="h-6 px-1.5 text-[11px] gap-1 text-destructive hover:text-destructive"
          title={mode === "pty" ? "发送 Ctrl+C 中断前台程序" : "取消当前命令 (Ctrl+C)"}
        >
          <Square className="w-3 h-3 fill-current" />
          <span className="hidden @[780px]:inline">停止</span>
        </Button>
      )}
      {mode === "pty" && !ptyDead && (
        <Button
          size="sm"
          variant="ghost"
          disabled={ending}
          onClick={onKillPty}
          className="h-6 w-6 p-0 hover:text-destructive"
          title="结束 PTY 会话（立即杀 shell；只关窗口由右上 X 负责）"
        >
          <Power className="w-3.5 h-3.5" />
        </Button>
      )}
      {onNewWindow && (
        <Button
          size="sm"
          variant="ghost"
          onClick={onNewWindow}
          className="h-6 w-6 p-0 hover:text-foreground"
          title="新建终端窗口（独立 shell，可同时开多个）"
        >
          <Plus className="w-3.5 h-3.5" />
        </Button>
      )}
      <Button
        size="sm"
        variant="ghost"
        onClick={onToggleSearch}
        className={`h-6 w-6 p-0 ${searchOpen ? "text-foreground bg-muted" : "hover:text-foreground"}`}
        title="搜索回滚 (Ctrl+F)"
      >
        <Search className="w-3.5 h-3.5" />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={onExport}
        className="h-6 w-6 p-0 hover:text-foreground"
        title="导出回滚为 .log"
      >
        <Download className="w-3.5 h-3.5" />
      </Button>
      <Button
        size="sm"
        variant="ghost"
        onClick={onClear}
        className="h-6 px-1.5 text-[11px] gap-1 hover:text-foreground"
        title="清屏 (Ctrl+L / clear)"
      >
        <Trash2 className="w-3 h-3" />
        <span className="hidden @[780px]:inline">清屏</span>
      </Button>

      <Button
        size="sm"
        variant="ghost"
        onClick={onToggleMaximize}
        className="h-6 w-6 p-0 hover:text-foreground"
        title={maximized ? "还原高度" : "最大化"}
      >
        {maximized ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
      </Button>

      <Button
        size="sm"
        variant="ghost"
        onClick={onClose}
        className="h-6 w-6 p-0 hover:text-destructive"
        title="关闭此终端窗口（其他终端窗口保留；Ctrl+` 隐藏全部）"
      >
        <X className="w-3.5 h-3.5" />
      </Button>
    </div>
  </div>
);

export interface TerminalSearchBarProps {
  searchText: string;
  searchCount: number;
  onSearchTextChange: (value: string) => void;
  onFindPrevious: () => void;
  onFindNext: () => void;
  onClose: () => void;
}

export const TerminalSearchBar: React.FC<TerminalSearchBarProps> = ({
  searchText,
  searchCount,
  onSearchTextChange,
  onFindPrevious,
  onFindNext,
  onClose,
}) => (
  <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-border/70 bg-muted/40 text-xs shrink-0">
    <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
    <input
      autoFocus
      value={searchText}
      onChange={(e) => onSearchTextChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (e.shiftKey) onFindPrevious();
          else onFindNext();
        } else if (e.key === "Escape") {
          onClose();
        }
      }}
      placeholder="搜索回滚… Enter 下一个 · Shift+Enter 上一个 · Esc 关闭"
      className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-muted-foreground/60 text-foreground"
    />
    {searchText && (
      <span className="font-mono text-[10px] text-muted-foreground tabular-nums shrink-0">
        {searchCount > 0 ? `${searchCount} 命中` : "无命中"}
      </span>
    )}
    <button
      type="button"
      onClick={onFindPrevious}
      className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
      title="上一个 (Shift+Enter)"
    >
      <ChevronUp className="w-3.5 h-3.5" />
    </button>
    <button
      type="button"
      onClick={onFindNext}
      className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
      title="下一个 (Enter)"
    >
      <ChevronDown className="w-3.5 h-3.5" />
    </button>
    <button
      type="button"
      onClick={onClose}
      className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-muted transition-colors"
      title="关闭 (Esc)"
    >
      <X className="w-3.5 h-3.5" />
    </button>
  </div>
);

export interface TerminalPreviewBarProps {
  preview: string;
  ports: readonly string[];
  lastCommand: string;
  busy: boolean;
  mode: TerminalMode;
  ptyDead: boolean;
  running: boolean;
  onPreviewChange: (value: string) => void;
  onRunPreview: () => void;
  onClearPreview: () => void;
}

export const TerminalPreviewBar: React.FC<TerminalPreviewBarProps> = ({
  preview,
  ports,
  lastCommand,
  busy,
  mode,
  ptyDead,
  running,
  onPreviewChange,
  onRunPreview,
  onClearPreview,
}) => (
  <div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-2 py-1 text-xs">
    {preview ? (
      <>
        <Textarea
          aria-label="待执行命令"
          className="min-h-10 max-h-24 flex-1 font-mono text-xs"
          value={preview}
          onChange={(e) => onPreviewChange(e.target.value)}
        />
        <Button size="xs" disabled={busy || mode === "probing" || ptyDead} onClick={onRunPreview}>
          {busy ? "终端忙碌" : "执行"}
        </Button>
        <Button variant="ghost" size="xs" onClick={onClearPreview}>
          取消
        </Button>
      </>
    ) : (
      <>
        {lastCommand && (
          <Button
            size="xs"
            variant="ghost"
            disabled={running}
            onClick={() => onPreviewChange(lastCommand)}
          >
            再次运行…
          </Button>
        )}
        {ports.map((url) => (
          <a
            key={url}
            className="shrink-0 text-primary hover:underline"
            href={url}
            target="_blank"
            rel="noreferrer"
          >
            {url} ↗
          </a>
        ))}
      </>
    )}
  </div>
);
