"use client";

import React, { useState, useCallback, useEffect, useMemo } from "react";
import {
  FileCode2,
  ChevronDown,
  LoaderCircle,
  FileDiff as FileDiffIcon,
  Check,
  ExternalLink,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Button } from "@/components/ui/button";
import {
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  FileDiff,
  createLinesFromText,
  parseUnifiedDiff,
  type FileDiffLine,
} from "@/components/primitives/FileDiff";
import { previewTurnEdit, type turnEdits } from "@/lib/turn-edits";
import type { TurnFileChangeSummary } from "@/lib/turn-edits-summary";
import { gitFile } from "@/lib/universal-api";
import { openFile } from "@/lib/workbench-actions";
import { SPRING_PRESS, SPRING_SWAP } from "@/lib/motion-primitives";
import { cn } from "@/lib/utils";

export interface TurnDiffViewerProps {
  edits?: ReturnType<typeof turnEdits>;
  files: string[];
  /** Optional precomputed per-file summaries with instant +/- line counts and inline diff fallbacks. */
  fileSummaries?: TurnFileChangeSummary[];
  /** True while the turn is still streaming tool calls. */
  running?: boolean;
  cwd?: string | null;
  className?: string;
  /** Controlled expanded state for the file list (defaults to collapsed single-row bar). */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onOpenChangesModal?: () => void;
}

interface FileDiffState {
  lines: FileDiffLine[];
  loading: boolean;
  error?: string;
}

interface FileLineCounts {
  additions: number;
  deletions: number;
}

/** Helper to format file path relative to cwd if possible */
function formatFilePath(
  file: string,
  cwd?: string | null,
): { name: string; relPath: string; dirPath: string; ext: string } {
  let rel = file.replace(/\\/g, "/");
  if (cwd) {
    const normCwd = cwd.replace(/\\/g, "/").replace(/\/$/, "");
    if (rel.startsWith(`${normCwd}/`)) {
      rel = rel.slice(normCwd.length + 1);
    } else if (/^[a-zA-Z]:\//.test(normCwd) && rel.toLowerCase().startsWith(`${normCwd.toLowerCase()}/`)) {
      rel = rel.slice(normCwd.length + 1);
    }
  }
  const parts = rel.split("/");
  const name = parts[parts.length - 1] || rel;
  const dirPath = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
  const extMatch = name.match(/\.([a-zA-Z0-9]+)$/);
  const ext = extMatch ? extMatch[1].toLowerCase() : "";
  return { name, relPath: rel, dirPath, ext };
}

function buildFallbackLines(summary: TurnFileChangeSummary | undefined): FileDiffLine[] {
  if (!summary) return [];
  if (summary.unifiedPatches.length > 0) {
    return summary.unifiedPatches.flatMap((patch, idx) =>
      parseUnifiedDiff(patch).lines.map((line) => ({
        ...line,
        id: `p${idx}-${line.id}`,
      })),
    );
  }
  if (summary.inlineDiffs.length > 0) {
    return summary.inlineDiffs.flatMap((chunk, idx) => {
      const chunkLines = createLinesFromText(chunk.oldText ?? "", chunk.newText);
      const tagged = chunkLines.map((line) => ({
        ...line,
        id: `c${idx}-${line.id}`,
      }));
      if (summary.inlineDiffs.length > 1) {
        return [
          {
            id: `hunk-${idx}`,
            type: "hunk" as const,
            content: `@@ 编辑片段 ${idx + 1} / ${summary.inlineDiffs.length} @@`,
          },
          ...tagged,
        ];
      }
      return tagged;
    });
  }
  return [];
}

function statusBadgeMeta(
  status: TurnFileChangeSummary["status"] | undefined,
): { label: string; className: string } | null {
  if (status === "added") {
    return {
      label: "A",
      className: "border-success/35 bg-success/10 text-success",
    };
  }
  if (status === "deleted") {
    return {
      label: "D",
      className: "border-destructive/35 bg-destructive/10 text-destructive",
    };
  }
  if (status === "modified") {
    return {
      label: "M",
      className: "border-warning/35 bg-warning/10 text-warning",
    };
  }
  return null;
}

export const TurnDiffViewer: React.FC<TurnDiffViewerProps> = ({
  files,
  edits,
  fileSummaries,
  running = false,
  cwd,
  className,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  onOpenChangesModal,
}) => {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [cache, setCache] = useState<Record<string, FileDiffState>>({});
  const [probedCounts, setProbedCounts] = useState<Record<string, FileLineCounts>>({});
  const [showAllFiles, setShowAllFiles] = useState(false);

  const summaryByPath = useMemo(() => {
    const map = new Map<string, TurnFileChangeSummary>();
    for (const s of fileSummaries ?? []) {
      map.set(s.path, s);
    }
    return map;
  }, [fileSummaries]);

  // For files whose tool call carried no inline diff blocks (`additions === null`),
  // lazily probe `gitFile` once the turn settles so per-file +N/-M counts appear automatically
  // and expanding the row reuses the cached lines without a duplicate request.
  useEffect(() => {
    if (running || !cwd || !fileSummaries || files.length === 0) return;
    const missing = files.filter((file) => {
      const s = summaryByPath.get(file);
      if (!s || s.additions !== null || s.deletions !== null) return false;
      if (cache[file] || probedCounts[file]) return false;
      return true;
    });
    if (missing.length === 0) return;
    let cancelled = false;
    // Cap automatic background probes to 8 files so huge refactors stay snappy.
    void Promise.all(
      missing.slice(0, 8).map(async (file) => {
        try {
          const steps = edits?.get(file);
          const res = steps ? await previewTurnEdit(cwd, file, steps) : await gitFile(cwd, file);
          let parsedLines: FileDiffLine[] = [];
          if (res.unified) {
            parsedLines = parseUnifiedDiff(res.unified).lines;
          } else if (res.after != null || res.before != null) {
            parsedLines = createLinesFromText(res.before ?? "", res.after ?? "");
          }
          if (cancelled) return;
          const additions = parsedLines.filter((l) => l.type === "added").length;
          const deletions = parsedLines.filter((l) => l.type === "removed").length;
          setProbedCounts((prev) => ({ ...prev, [file]: { additions, deletions } }));
          setCache((prev) => (prev[file] ? prev : { ...prev, [file]: { lines: parsedLines, loading: false } }));
        } catch {
          // Non-git workspace or deleted file: stay quiet until user explicitly expands.
        }
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [running, cwd, fileSummaries, files, summaryByPath, edits, cache, probedCounts]);

  const loadFileDiff = useCallback(
    async (file: string) => {
      if (cache[file] && !cache[file].loading) {
        return;
      }

      const summary = summaryByPath.get(file);
      setCache((prev) => ({
        ...prev,
        [file]: { lines: [], loading: true },
      }));

      try {
        let parsedLines: FileDiffLine[] = [];
        if (cwd) {
          const steps = edits?.get(file);
          try {
            const res = steps ? await previewTurnEdit(cwd, file, steps) : await gitFile(cwd, file);
            if (res.unified) {
              parsedLines = parseUnifiedDiff(res.unified).lines;
            } else if (res.after != null || res.before != null) {
              parsedLines = createLinesFromText(res.before ?? "", res.after ?? "");
            }
          } catch (fetchErr) {
            const fallback = buildFallbackLines(summary);
            if (fallback.length > 0) {
              parsedLines = fallback;
            } else {
              throw fetchErr;
            }
          }
        }
        if (parsedLines.length === 0) {
          parsedLines = buildFallbackLines(summary);
        }

        setCache((prev) => ({
          ...prev,
          [file]: { lines: parsedLines, loading: false },
        }));
      } catch (err) {
        setCache((prev) => ({
          ...prev,
          [file]: {
            lines: [],
            loading: false,
            error: (err as Error).message || "获取 Diff 失败",
          },
        }));
      }
    },
    [cache, cwd, edits, summaryByPath],
  );

  const toggleFile = (file: string) => {
    if (expandedFile === file) {
      setExpandedFile(null);
    } else {
      setExpandedFile(file);
      void loadFileDiff(file);
    }
  };

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let hasStats = false;
    for (const file of files) {
      const cached = cache[file];
      if (cached && !cached.loading && cached.lines.length > 0) {
        additions += cached.lines.filter((l) => l.type === "added").length;
        deletions += cached.lines.filter((l) => l.type === "removed").length;
        hasStats = true;
        continue;
      }
      const s = summaryByPath.get(file);
      if (s && (s.additions !== null || s.deletions !== null)) {
        additions += s.additions ?? 0;
        deletions += s.deletions ?? 0;
        hasStats = true;
        continue;
      }
      const probed = probedCounts[file];
      if (probed) {
        additions += probed.additions;
        deletions += probed.deletions;
        hasStats = true;
      }
    }
    return { additions, deletions, hasStats };
  }, [files, cache, summaryByPath, probedCounts]);

  if (!files || files.length === 0) return null;

  const visibleCap = 4;
  const displayedFiles =
    files.length <= visibleCap || showAllFiles ? files : files.slice(-visibleCap);

  return (
    <div
      data-slot="turn-diff-viewer"
      className={cn("select-none text-xs", className)}
    >
      <CollapsibleRoot
        open={isOpen}
        onOpenChange={setOpen}
        className="overflow-hidden rounded-xl border border-border/70 bg-card/85 shadow-xs"
      >
        {/* Compact single-row bubble review bar (collapsed by default) */}
        <div className="flex items-center justify-between gap-2 px-3 py-1.5">
          <CollapsibleTrigger
            data-slot="turn-diff-trigger"
            className="group/trigger flex min-w-0 flex-1 items-center gap-2 py-0.5 text-left outline-none cursor-pointer focus-visible:ring-1 focus-visible:ring-ring rounded-sm"
          >
            <FileDiffIcon
              className={cn("size-3.5 shrink-0", running ? "text-signal" : "text-primary")}
            />
            <span className="font-medium text-foreground truncate">
              {running ? `已修改 ${files.length} 个文件` : `${files.length} 个文件已修改`}
            </span>
            {totals.hasStats && (totals.additions > 0 || totals.deletions > 0) && (
              <span
                data-slot="turn-diff-totals"
                className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-semibold tabular-nums"
              >
                {totals.additions > 0 && (
                  <span className="text-success">+{totals.additions}</span>
                )}
                {totals.deletions > 0 && (
                  <span className="text-destructive">−{totals.deletions}</span>
                )}
              </span>
            )}
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 -rotate-90 group-aria-expanded/trigger:rotate-0 motion-reduce:transition-none" />
          </CollapsibleTrigger>

          {!running && onOpenChangesModal && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-slot="turn-diff-review"
              onClick={onOpenChangesModal}
              className="h-6 gap-1 px-2 text-[11px] shrink-0"
              title="打开本轮改动审查与逐文件还原面板"
            >
              <FileDiffIcon className="size-3" />
              <span>审查</span>
            </Button>
          )}
        </div>

        {/* Expanded per-file list + inline diff preview */}
        <CollapsibleContent className="overflow-hidden outline-none">
          {isOpen && (
            <div className="border-t border-border/60 p-2 space-y-1">
              {displayedFiles.map((file) => {
                const isSelected = expandedFile === file;
                const { name, relPath, dirPath, ext } = formatFilePath(file, cwd);
                const diffData = cache[file];
                const summary = summaryByPath.get(file);
                const probed = probedCounts[file];

                const addCount =
                  diffData && !diffData.loading && diffData.lines.length > 0
                    ? diffData.lines.filter((l) => l.type === "added").length
                    : summary?.additions != null
                      ? summary.additions
                      : probed?.additions ?? null;
                const delCount =
                  diffData && !diffData.loading && diffData.lines.length > 0
                    ? diffData.lines.filter((l) => l.type === "removed").length
                    : summary?.deletions != null
                      ? summary.deletions
                      : probed?.deletions ?? null;
                const statusMeta = statusBadgeMeta(summary?.status);

                return (
                  <div key={file} className="space-y-1">
                    <div className="flex items-center gap-1">
                      <motion.button
                        type="button"
                        onClick={() => toggleFile(file)}
                        whileTap={{ scale: 0.99 }}
                        transition={SPRING_PRESS}
                        title={relPath}
                        className={cn(
                          "min-w-0 flex-1 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 font-mono text-xs transition-colors outline-none cursor-pointer text-left",
                          isSelected
                            ? "border-primary/50 bg-primary/10 text-foreground font-medium"
                            : "border-border/60 bg-muted/25 text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <FileCode2 className="size-3.5 shrink-0 opacity-70" />
                          {statusMeta ? (
                            <span
                              className={cn(
                                "text-[9.5px] leading-none px-1 py-0.5 rounded border font-mono font-semibold shrink-0",
                                statusMeta.className,
                              )}
                            >
                              {statusMeta.label}
                            </span>
                          ) : ext ? (
                            <span className="text-[9.5px] leading-none px-1 py-0.5 rounded border border-border/70 bg-muted/60 text-muted-foreground font-sans font-semibold shrink-0 uppercase">
                              {ext}
                            </span>
                          ) : null}
                          <span className="font-semibold text-foreground truncate max-w-[220px]">
                            {name}
                          </span>
                          {dirPath && (
                            <span className="text-[10px] text-muted-foreground/65 truncate min-w-0 hidden sm:inline">
                              {dirPath}
                            </span>
                          )}
                          {summary && summary.editCount > 1 && (
                            <span className="text-[10px] text-muted-foreground/70 shrink-0 tabular-nums">
                              ×{summary.editCount}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {(addCount !== null || delCount !== null) &&
                            ((addCount ?? 0) > 0 || (delCount ?? 0) > 0) && (
                              <span
                                data-slot="turn-diff-file-stats"
                                className="font-mono text-[10.5px] tabular-nums font-semibold flex items-center gap-1"
                              >
                                {(addCount ?? 0) > 0 && (
                                  <span className="text-success">+{addCount}</span>
                                )}
                                {(delCount ?? 0) > 0 && (
                                  <span className="text-destructive">−{delCount}</span>
                                )}
                              </span>
                            )}
                          {diffData?.loading ? (
                            <LoaderCircle className="size-3 animate-spin text-primary" />
                          ) : (
                            <motion.span
                              animate={{ rotate: isSelected ? 180 : 0 }}
                              transition={SPRING_SWAP}
                            >
                              <ChevronDown className="size-3.5 opacity-60" />
                            </motion.span>
                          )}
                        </div>
                      </motion.button>
                      {cwd && (
                        <button
                          type="button"
                          onClick={() => void openFile(cwd, relPath)}
                          title={`在编辑器中打开 ${relPath}`}
                          aria-label={`在编辑器中打开 ${name}`}
                          className="shrink-0 rounded-md border border-transparent p-1.5 text-muted-foreground hover:border-border/60 hover:bg-muted/60 hover:text-foreground transition-colors cursor-pointer"
                        >
                          <ExternalLink className="size-3" />
                        </button>
                      )}
                    </div>

                    {/* Inline FileDiff view for this file */}
                    <AnimatePresence mode="wait">
                      {isSelected && (
                        <motion.div
                          key={`${file}-diff`}
                          initial={{ opacity: 0, y: -4 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -4 }}
                          transition={{ duration: 0.18 }}
                          className="pt-0.5"
                        >
                          {cache[file]?.loading ? (
                            <div className="flex items-center justify-center p-4 text-xs text-muted-foreground gap-2 rounded-lg border border-border/50 bg-background/50">
                              <LoaderCircle className="size-4 animate-spin text-primary" />
                              <span>正在加载 {name} 的代码差异…</span>
                            </div>
                          ) : cache[file]?.error ? (
                            <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                              {cache[file]?.error}
                            </div>
                          ) : cache[file]?.lines && cache[file]?.lines.length > 0 ? (
                            <FileDiff
                              file={relPath}
                              lines={cache[file]?.lines || []}
                              status="complete"
                              defaultOpen={true}
                              maxHeight={280}
                            />
                          ) : (
                            <div className="flex items-center justify-center p-3 text-xs text-muted-foreground gap-2 rounded-lg border border-border/50 bg-background/50">
                              <Check className="size-3.5 text-success" />
                              <span>该文件无未暂存的代码改动（或改动已提交）</span>
                            </div>
                          )}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                );
              })}
              {files.length > visibleCap && (
                <button
                  type="button"
                  onClick={() => setShowAllFiles((s) => !s)}
                  className="w-full flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-border/70 bg-muted/20 py-1.5 font-mono text-[11px] text-muted-foreground hover:bg-muted/50 hover:text-foreground transition-colors cursor-pointer select-none"
                  title={
                    showAllFiles
                      ? `收拢为最新 ${visibleCap} 个文件`
                      : `展开其余 ${files.length - visibleCap} 个修改文件`
                  }
                >
                  <span>
                    {showAllFiles
                      ? `收拢为最新 ${visibleCap} 个`
                      : `展开其余 ${files.length - visibleCap} 个修改文件`}
                  </span>
                  <ChevronDown
                    className={cn(
                      "size-3.5 transition-transform duration-200",
                      showAllFiles && "rotate-180",
                    )}
                  />
                </button>
              )}
            </div>
          )}
        </CollapsibleContent>
      </CollapsibleRoot>
    </div>
  );
};
