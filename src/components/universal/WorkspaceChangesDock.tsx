import React, { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, FileDiff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { invalidateGit, useGitNumstatQuery } from "@/lib/acp-queries";
import { cn } from "@/lib/utils";

export interface WorkspaceChangesDockProps {
  cwd: string | null;
  isStreaming: boolean;
  onOpenReview: (file?: string) => void;
  className?: string;
}

function splitFilePath(rawPath: string): { name: string; dir: string; ext: string } {
  const normalized = rawPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  const name = idx >= 0 ? normalized.slice(idx + 1) : normalized;
  const dir = idx >= 0 ? normalized.slice(0, idx) : "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase().slice(0, 4) : "";
  return { name, dir, ext };
}

function statusIndicatorClass(status: string): string {
  if (status === "A" || status === "?") return "border-success/35 bg-success/10 text-success";
  if (status === "D") return "border-destructive/35 bg-destructive/10 text-destructive";
  if (status === "U") return "border-warning/35 bg-warning/10 text-warning";
  return "border-border/70 bg-muted/60 text-muted-foreground";
}

/**
 * Compact cross-turn workspace changes summary dock above the composer.
 * Shows total changed files and +/- line counts collapsed to a single row by
 * default, expands into a dense scrollable file list, and opens GitChangesModal
 * on Review or file click. Driven by TanStack Query (invalidated via fsWatch
 * and turn settlement — zero polling).
 */
export const WorkspaceChangesDock: React.FC<WorkspaceChangesDockProps> = ({
  cwd,
  isStreaming,
  onOpenReview,
  className,
}) => {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const prevStreamingRef = useRef(isStreaming);
  const prevCwdRef = useRef(cwd);

  const query = useGitNumstatQuery(cwd, Boolean(cwd));

  // Collapse cleanly when switching workspaces.
  useEffect(() => {
    if (prevCwdRef.current !== cwd) {
      prevCwdRef.current = cwd;
      setOpen(false);
    }
  }, [cwd]);

  // Refresh git numstat immediately whenever an active agent turn finishes.
  useEffect(() => {
    if (prevStreamingRef.current && !isStreaming && cwd) {
      invalidateGit(qc);
    }
    prevStreamingRef.current = isStreaming;
  }, [isStreaming, cwd, qc]);

  const data = query.data;
  if (!cwd || !data || data.totalFiles === 0) return null;

  return (
    <div
      data-slot="workspace-changes-dock"
      className={cn(
        "mx-auto w-full max-w-3xl xl:max-w-4xl 2xl:max-w-5xl px-3 pb-1.5 select-none",
        className,
      )}
    >
      <CollapsibleRoot
        open={open}
        onOpenChange={setOpen}
        className="overflow-hidden rounded-xl border border-border/70 bg-card/85 text-xs shadow-xs"
      >
        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
          <CollapsibleTrigger
            data-slot="workspace-changes-trigger"
            className="group/trigger flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left outline-none cursor-pointer focus-visible:ring-1 focus-visible:ring-ring rounded-sm"
          >
            <span className="font-medium text-foreground truncate">
              {data.totalFiles} 个文件已修改
            </span>
            <span
              data-slot="workspace-changes-totals"
              className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-semibold tabular-nums"
            >
              <span className="text-success">+{data.totalAdditions}</span>
              <span className="text-destructive">−{data.totalDeletions}</span>
            </span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 -rotate-90 group-aria-expanded/trigger:rotate-0 motion-reduce:transition-none" />
          </CollapsibleTrigger>

          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onOpenReview()}
            className="h-6 gap-1 px-2 text-[11px] shrink-0"
            title="在 Git 变更审查面板中查看并提交改动"
          >
            <FileDiff className="size-3" />
            <span>审查</span>
          </Button>
        </div>

        <CollapsibleContent className="overflow-hidden outline-none">
          {open && (
            <div className="max-h-52 overflow-y-auto overscroll-contain border-t border-border/60 py-1">
              {data.files.map((file) => {
                const { name, dir, ext } = splitFilePath(file.path);
                return (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => onOpenReview(file.path)}
                    title={file.path}
                    className="flex w-full min-w-0 items-center justify-between gap-3 px-3 py-1 text-left transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:outline-none cursor-pointer"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span
                        className={cn(
                          "w-8 shrink-0 rounded border px-1 py-px text-center font-mono text-[9.5px] font-semibold leading-tight",
                          statusIndicatorClass(file.status),
                        )}
                      >
                        {ext || file.status}
                      </span>
                      <span className="font-mono text-[11.5px] font-medium text-foreground truncate shrink-0 max-w-[45%]">
                        {name}
                      </span>
                      {dir && (
                        <span className="font-mono text-[11px] text-muted-foreground/70 truncate min-w-0">
                          {dir}
                        </span>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums flex items-center gap-1.5">
                      {file.binary ? (
                        <span className="text-muted-foreground">二进制</span>
                      ) : (
                        <>
                          <span className="text-success">+{file.additions}</span>
                          <span className="text-destructive">−{file.deletions}</span>
                        </>
                      )}
                    </span>
                  </button>
                );
              })}
              {data.truncated && (
                <div className="px-3 py-1 text-[10.5px] text-muted-foreground">
                  仅展示前 {data.files.length} 个文件，点击右上角「审查」查看全部。
                </div>
              )}
            </div>
          )}
        </CollapsibleContent>
      </CollapsibleRoot>
    </div>
  );
};
