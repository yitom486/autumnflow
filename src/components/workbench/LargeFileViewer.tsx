/**
 * High-performance 2GB Chunked Large-File Viewer.
 *
 * Streams 128KB UTF-8 aligned windows directly off disk via `/api/universal/fs/chunk`
 * and supports 2GB streaming disk search via `/api/universal/fs/search-file`.
 * Provides format-aware smart views for JSONL/NDJSON, Markdown, CSV/TSV, JSON, and plain text.
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Check,
  ExternalLink,
  FileCode2,
  Loader2,
  Search,
  Table as TableIcon,
  WrapText,
  X,
  Braces,
  BookOpen,
} from "lucide-react";
import {
  fsReadChunk,
  fsSearchFile,
  type FsChunkResult,
  type FsSearchFileMatch,
} from "@/lib/fs-api";
import { isCsvFile, isJsonlFile, isMarkdownFile } from "@/lib/file-kinds";
import { AcpStandaloneMarkdown } from "@/components/assistant/AcpMarkdown";
import { cn } from "@/lib/utils";

export interface LargeFileViewerProps {
  cwd: string;
  path: string;
  fileSize?: number;
}

type SmartMode = "smart" | "raw";

const CHUNK_SIZE = 128 * 1024; // 128KB per window

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function joinDesktopPath(cwd: string, rel: string): string {
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const cleanBase = cwd.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").split("/").join(sep);
  return `${cleanBase}${sep}${cleanRel}`;
}

interface ParsedJsonlRow {
  idx: number;
  raw: string;
  parsed: Record<string, unknown> | null;
  summary: string;
  meta: string;
}

function parseJsonlLines(text: string): ParsedJsonlRow[] {
  const lines = text.split("\n");
  const rows: ParsedJsonlRow[] = [];
  for (let i = 0; i < lines.length && rows.length < 400; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    try {
      const val: unknown = JSON.parse(raw);
      if (val && typeof val === "object" && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        const metaParts: string[] = [];
        for (const k of ["timestamp", "time", "createdAt", "date", "sender", "senderName", "author", "role", "type", "id"]) {
          const v = rec[k];
          if (typeof v === "string" || typeof v === "number") {
            metaParts.push(`${k}: ${String(v).slice(0, 40)}`);
            if (metaParts.length >= 3) break;
          }
        }
        let summary = "";
        for (const k of ["content", "text", "message", "body", "title", "name", "summary"]) {
          const v = rec[k];
          if (typeof v === "string" && v.trim()) {
            summary = v.replace(/\s+/g, " ").trim().slice(0, 220);
            break;
          }
        }
        if (!summary) {
          summary = Object.entries(rec)
            .slice(0, 4)
            .map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 40) : JSON.stringify(v)?.slice(0, 40)}`)
            .join(" · ");
        }
        rows.push({ idx: i + 1, raw, parsed: rec, summary, meta: metaParts.join(" · ") });
        continue;
      }
    } catch {
      // Partial boundary line or non-object JSON
    }
    rows.push({ idx: i + 1, raw, parsed: null, summary: raw.slice(0, 220), meta: "" });
  }
  return rows;
}

function parseCsvRows(text: string, isTsv: boolean): string[][] {
  const sep = isTsv ? "\t" : ",";
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0).slice(0, 200);
  return lines.map((line) => {
    if (isTsv) return line.split(sep);
    const cols: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === sep && !inQuotes) {
        cols.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cols.push(cur);
    return cols;
  });
}

export const LargeFileViewer: React.FC<LargeFileViewerProps> = ({ cwd, path, fileSize }) => {
  const isJsonl = isJsonlFile(path);
  const isMd = isMarkdownFile(path);
  const isCsv = isCsvFile(path);
  const hasSmartView = isJsonl || isMd || isCsv;

  const [mode, setMode] = useState<SmartMode>(hasSmartView ? "smart" : "raw");
  const [wrap, setWrap] = useState(true);
  const [offset, setOffset] = useState(0);
  const [chunk, setChunk] = useState<FsChunkResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expandedRow, setExpandedRow] = useState<number | null>(null);

  // 2GB Streaming Disk Search
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<FsSearchFileMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchNextOffset, setSearchNextOffset] = useState<number | null>(null);

  useEffect(() => {
    setOffset(0);
    setMode(hasSmartView ? "smart" : "raw");
    setExpandedRow(null);
    setMatches([]);
    setSearchTruncated(false);
    setSearchNextOffset(null);
  }, [cwd, path, hasSmartView]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void fsReadChunk(cwd, path, { offset, length: CHUNK_SIZE, alignLines: true })
      .then((res) => {
        if (cancelled) return;
        setChunk(res);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cwd, path, offset]);

  const runSearch = useCallback(
    async (startOffset = 0, append = false) => {
      if (!searchQuery.trim()) return;
      setSearching(true);
      try {
        const res = await fsSearchFile(cwd, path, searchQuery.trim(), { offset: startOffset, limit: 50 });
        setMatches((prev) => (append ? [...prev, ...res.matches] : res.matches));
        setSearchTruncated(res.truncated);
        setSearchNextOffset(res.nextOffset);
      } catch {
        if (!append) setMatches([]);
      } finally {
        setSearching(false);
      }
    },
    [cwd, path, searchQuery],
  );

  const totalSize = chunk?.size ?? fileSize ?? 0;
  const maxOffset = Math.max(0, totalSize - CHUNK_SIZE);
  const pct = totalSize > 0 ? Math.min(100, ((chunk?.startOffset ?? offset) / Math.max(1, totalSize)) * 100) : 0;

  const jsonlRows = useMemo(
    () => (isJsonl && mode === "smart" && chunk?.text ? parseJsonlLines(chunk.text) : []),
    [isJsonl, mode, chunk?.text],
  );
  const csvRows = useMemo(
    () => (isCsv && mode === "smart" && chunk?.text ? parseCsvRows(chunk.text, /\.tsv$/i.test(path)) : []),
    [isCsv, mode, chunk?.text, path],
  );

  const canOpenDesktop = Boolean(window.autumnflow?.openPath);

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Top Toolbar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2 min-w-0">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          <span className="truncate">大文件分块流式阅读</span>
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] shrink-0">
            {formatBytes(totalSize)}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {hasSmartView && (
            <div className="inline-flex items-center rounded border border-border bg-background/70 p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setMode("smart")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors cursor-pointer inline-flex items-center gap-1",
                  mode === "smart" ? "bg-accent text-foreground font-medium" : "hover:text-foreground",
                )}
              >
                {isJsonl ? <Braces className="h-2.5 w-2.5" /> : isCsv ? <TableIcon className="h-2.5 w-2.5" /> : <BookOpen className="h-2.5 w-2.5" />}
                <span>{isJsonl ? "JSONL 记录" : isCsv ? "表格" : "阅读"}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode("raw")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors cursor-pointer",
                  mode === "raw" ? "bg-accent text-foreground font-medium" : "hover:text-foreground",
                )}
              >
                原文
              </button>
            </div>
          )}

          {mode === "raw" && (
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              className={cn(
                "rounded p-1 transition-colors cursor-pointer",
                wrap ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
              )}
              title="切换自动换行"
            >
              <WrapText className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setSearchOpen((v) => !v)}
            className={cn(
              "inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors cursor-pointer",
              searchOpen ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
            )}
            title="在 2GB 文件内流式全文检索"
          >
            <Search className="h-3 w-3" />
            <span>全文检索</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (!chunk?.text) return;
              void navigator.clipboard.writeText(chunk.text).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }).catch(() => {});
            }}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            title="复制当前分段文本"
          >
            {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? "已复制" : "复制本段"}</span>
          </button>

          {canOpenDesktop && (
            <button
              type="button"
              onClick={() => void window.autumnflow?.openPath?.(joinDesktopPath(cwd, path))}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="使用系统默认应用打开"
            >
              <ExternalLink className="h-3 w-3" />
              <span>系统打开</span>
            </button>
          )}
        </div>
      </div>

      {/* Byte-Range Navigation Scrubber */}
      <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-border bg-muted/10 px-3 text-[11px] text-muted-foreground">
        <button
          type="button"
          disabled={offset <= 0 || loading}
          onClick={() => setOffset(0)}
          title="回到文件开头"
          className="rounded border border-border p-0.5 hover:bg-accent hover:text-foreground disabled:opacity-35 cursor-pointer"
        >
          <ChevronsLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={!chunk?.hasPrev || loading}
          onClick={() => setOffset(Math.max(0, (chunk?.startOffset ?? offset) - CHUNK_SIZE))}
          className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:opacity-35 cursor-pointer"
        >
          <ChevronLeft className="h-3 w-3" />
          <span>上一段</span>
        </button>

        <input
          type="range"
          min={0}
          max={1000}
          value={maxOffset > 0 ? Math.round(((chunk?.startOffset ?? offset) / maxOffset) * 1000) : 0}
          onChange={(e) => {
            const ratio = Number(e.target.value) / 1000;
            setOffset(Math.floor(ratio * maxOffset));
          }}
          aria-label="大文件字节偏移进度"
          className="flex-1 h-1.5 accent-primary cursor-pointer"
        />

        <button
          type="button"
          disabled={!chunk?.hasNext || loading}
          onClick={() => setOffset(chunk?.endOffset ?? offset + CHUNK_SIZE)}
          className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:opacity-35 cursor-pointer"
        >
          <span>下一段</span>
          <ChevronRight className="h-3 w-3" />
        </button>
        <button
          type="button"
          disabled={offset >= maxOffset || loading}
          onClick={() => setOffset(maxOffset)}
          title="跳到文件末尾"
          className="rounded border border-border p-0.5 hover:bg-accent hover:text-foreground disabled:opacity-35 cursor-pointer"
        >
          <ChevronsRight className="h-3.5 w-3.5" />
        </button>

        <span className="ml-1 font-mono text-[10px] tabular-nums shrink-0">
          {pct.toFixed(1)}% · {formatBytes(chunk?.startOffset ?? offset)} – {formatBytes(chunk?.endOffset ?? offset)}
        </span>
      </div>

      {/* Streaming 2GB Search Drawer */}
      {searchOpen && (
        <div className="shrink-0 border-b border-border bg-muted/15 px-3 py-2 space-y-2 text-xs">
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void runSearch(0, false);
            }}
          >
            <input
              autoFocus
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="磁盘流式搜索整个大文件（支持 2GB，点击命中行瞬间跳转）…"
              className="h-7 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-ring"
            />
            <button
              type="submit"
              disabled={searching || !searchQuery.trim()}
              className="h-7 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 cursor-pointer"
            >
              {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "搜索"}
            </button>
            <button
              type="button"
              onClick={() => setSearchOpen(false)}
              className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </form>

          {matches.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-md border border-border bg-background divide-y divide-border/50">
              {matches.map((m, i) => (
                <button
                  key={`${m.offset}-${i}`}
                  type="button"
                  onClick={() => setOffset(Math.max(0, m.offset - 1024))}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-accent/60 cursor-pointer"
                >
                  <span className="font-mono text-[10px] text-primary shrink-0">{formatBytes(m.offset)}</span>
                  <span className="truncate font-mono text-[11px] text-foreground/90">{m.snippet}</span>
                </button>
              ))}
              {searchTruncated && searchNextOffset !== null && (
                <button
                  type="button"
                  disabled={searching}
                  onClick={() => void runSearch(searchNextOffset, true)}
                  className="w-full py-1.5 text-center text-[11px] text-primary hover:bg-accent/50 cursor-pointer"
                >
                  继续向后搜索…
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Body Content */}
      <div className="relative flex-1 min-h-0 overflow-auto select-text">
        {loading && !chunk ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>正在流式读取分段…</span>
          </div>
        ) : error ? (
          <div className="flex h-full items-center justify-center p-6 text-xs text-destructive">{error}</div>
        ) : chunk?.binary ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
            <p>检测到二进制大文件（{formatBytes(chunk.size)}），不支持按纯文本展示。</p>
            {canOpenDesktop && (
              <button
                type="button"
                onClick={() => void window.autumnflow?.openPath?.(joinDesktopPath(cwd, path))}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 cursor-pointer"
              >
                使用系统默认应用打开
              </button>
            )}
          </div>
        ) : isJsonl && mode === "smart" ? (
          <div className="p-3 space-y-2">
            {jsonlRows.map((row) => {
              const expanded = expandedRow === row.idx;
              return (
                <div
                  key={row.idx}
                  className="rounded-lg border border-border/70 bg-card/60 px-3 py-2 text-xs transition-colors hover:border-border"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedRow(expanded ? null : row.idx)}
                    className="flex w-full items-start justify-between gap-3 text-left cursor-pointer"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      {row.meta && (
                        <div className="font-mono text-[10px] text-muted-foreground truncate">{row.meta}</div>
                      )}
                      <div className="text-foreground/95 break-words">{row.summary}</div>
                    </div>
                    <span className="font-mono text-[10px] text-muted-foreground/70 shrink-0">#{row.idx}</span>
                  </button>
                  {expanded && (
                    <pre className="mt-2 overflow-x-auto rounded-md border border-border/60 bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                      {row.parsed ? JSON.stringify(row.parsed, null, 2) : row.raw}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        ) : isMd && mode === "smart" ? (
          <div className="px-8 py-6">
            <div className="max-w-4xl mx-auto">
              <AcpStandaloneMarkdown content={chunk?.text ?? ""} className="text-sm leading-relaxed" />
            </div>
          </div>
        ) : isCsv && mode === "smart" && csvRows.length > 0 ? (
          <div className="p-3">
            <table className="w-full border-collapse text-left font-mono text-[11px]">
              <tbody>
                {csvRows.map((cols, rIdx) => (
                  <tr
                    key={rIdx}
                    className={cn(
                      "border-b border-border/60",
                      rIdx === 0 && offset === 0 ? "bg-muted/50 font-semibold text-foreground" : "hover:bg-muted/20",
                    )}
                  >
                    <td className="border-r border-border/50 px-2 py-1 text-muted-foreground/60 tabular-nums w-10">
                      {rIdx + 1}
                    </td>
                    {cols.map((cell, cIdx) => (
                      <td key={cIdx} className="border-r border-border/40 px-2 py-1 max-w-xs truncate" title={cell}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <pre
            className={cn(
              "p-4 font-mono text-xs leading-relaxed text-foreground/95",
              wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
            )}
          >
            {chunk?.text ?? ""}
          </pre>
        )}
      </div>
    </div>
  );
};

export default LargeFileViewer;
