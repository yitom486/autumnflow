import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Globe,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { fileLike, resolveFileReference } from "@/lib/file-references";
import {
  fsHtmlSliceUrl,
  fsMount,
  fsPreviewUrl,
  fsRead,
  fsReadRaw,
  fsSearchFile,
  type FsSearchFileMatch,
} from "@/lib/fs-api";
import { openFile } from "@/lib/workbench-actions";
import { useThemeStore } from "@/stores/useThemeStore";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { useStudioStore } from "@/stores/useStudioStore";
import { cn } from "@/lib/utils";

export interface HtmlFilePreviewProps {
  code: string;
  cwd: string | null;
  path: string;
  extraRoots?: readonly string[];
  mountToken?: string;
  fileSize?: number;
  largeFile?: boolean;
}

const CHUNKED_AUTO_THRESHOLD = 8 * 1024 * 1024; // >8MB HTML defaults to 60fps 256KB chunked streaming reader
const SLICE_LENGTH = 256 * 1024; // 256KB per slice
const MAX_INLINED_ASSET_BYTES = 8 * 1024 * 1024;
const LOCAL_CSS_RE = /<link\b([^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*)>/gi;
const LOCAL_IMG_RE = /<img\b([^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*)>/gi;

function formatBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function extractAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").trim() : null;
}

function isRemoteOrDataUrl(url: string): boolean {
  return /^(?:https?:|data:|blob:|mailto:|tel:|#)/i.test(url.trim());
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read asset as data URL"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("FileReader error"));
    reader.readAsDataURL(blob);
  });
}

function buildLinkBridgeScript(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<script>
(function() {
  var TOKEN = ${safeToken};
  document.addEventListener("click", function(ev) {
    var el = ev.target;
    while (el && el.tagName !== "A") el = el.parentElement;
    if (!el) return;
    var href = el.getAttribute("href");
    if (!href) return;
    if (href.charAt(0) === "#") {
      ev.preventDefault();
      var targetId = href.slice(1);
      if (!targetId) return;
      var target = document.getElementById(targetId) || document.getElementsByName(targetId)[0];
      if (target && target.scrollIntoView) target.scrollIntoView({ behavior: "smooth" });
      return;
    }
    ev.preventDefault();
    parent.postMessage({ type: "autumnflow:html-link", token: TOKEN, href: href }, "*");
  }, true);
})();
</script>`;
}

function wrapHtmlDocument(code: string, theme: string): string {
  if (/<html[\s>]|<!doctype/i.test(code)) return code;
  const isDark = theme !== "light";
  return `<!DOCTYPE html>
<html lang="zh-CN"${isDark ? ' class="dark"' : ""}>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    :root { color-scheme: ${isDark ? "dark" : "light"}; }
    body {
      background-color: Canvas;
      color: CanvasText;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      margin: 0;
      padding: 1.5rem;
      line-height: 1.6;
    }
  </style>
</head>
<body>
${code}
</body>
</html>`;
}

function injectBridgeScript(html: string, bridgeScript: string): string {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${bridgeScript}</body>`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, `${bridgeScript}</html>`);
  return `${html}\n${bridgeScript}`;
}

async function inlineLocalAssets(
  html: string,
  ctx: { cwd: string; path: string; extraRoots?: readonly string[] },
  isCancelled: () => boolean,
): Promise<string> {
  let budget = 0;
  let out = html;

  for (const match of Array.from(out.matchAll(LOCAL_CSS_RE))) {
    if (isCancelled()) return out;
    const href = extractAttr(match[1] ?? "", "href");
    if (!href || isRemoteOrDataUrl(href)) continue;
    const target = resolveFileReference(href, { cwd: ctx.cwd, currentFilePath: ctx.path, extraRoots: ctx.extraRoots });
    if (!target) continue;
    try {
      const f = await fsRead(target.cwd, target.path);
      if (isCancelled() || budget + f.size > MAX_INLINED_ASSET_BYTES) continue;
      budget += f.size;
      const safeCss = f.text.replace(/<\/style>/gi, "<\\/style>");
      out = out.replace(match[0], `<style>${safeCss}</style>`);
    } catch {}
  }

  for (const match of Array.from(out.matchAll(LOCAL_IMG_RE))) {
    if (isCancelled()) return out;
    const src = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!src || isRemoteOrDataUrl(src)) continue;
    const target = resolveFileReference(src, { cwd: ctx.cwd, currentFilePath: ctx.path, extraRoots: ctx.extraRoots });
    if (!target) continue;
    try {
      const raw = await fsReadRaw(target.cwd, target.path);
      if (isCancelled() || budget + raw.size > MAX_INLINED_ASSET_BYTES) continue;
      budget += raw.size;
      const dataUrl = await blobToDataUrl(raw.blob);
      if (isCancelled()) return out;
      out = out.replace(match[0], match[0].replace(src, dataUrl));
    } catch {}
  }
  return out;
}

function joinDesktopPath(cwd: string, rel: string): string {
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const cleanBase = cwd.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").split("/").join(sep);
  return `${cleanBase}${sep}${cleanRel}`;
}

export const HtmlFilePreview: React.FC<HtmlFilePreviewProps> = ({
  code,
  cwd,
  path,
  extraRoots,
  mountToken: propMountToken,
  fileSize,
  largeFile = false,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const token = useId();
  const [refreshKey, setRefreshKey] = useState(0);
  const [resolvedMountToken, setResolvedMountToken] = useState<string | undefined>(propMountToken);

  const totalBytes = fileSize ?? code.length;
  const isHuge = largeFile || totalBytes > CHUNKED_AUTO_THRESHOLD;
  const [mode, setMode] = useState<"chunked" | "stream">(() =>
    totalBytes > CHUNKED_AUTO_THRESHOLD ? "chunked" : "stream",
  );
  const [sliceOffset, setSliceOffset] = useState(0);

  // In-file 2GB disk search state
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<FsSearchFileMatch[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchNextOffset, setSearchNextOffset] = useState<number | null>(null);

  useEffect(() => {
    setResolvedMountToken(propMountToken);
    setSliceOffset(0);
    setMode(totalBytes > CHUNKED_AUTO_THRESHOLD ? "chunked" : "stream");
    setMatches([]);
    setSearchTruncated(false);
    setSearchNextOffset(null);
  }, [propMountToken, path, totalBytes]);

  useEffect(() => {
    if (resolvedMountToken || !cwd) return;
    let cancelled = false;
    void fsMount(cwd)
      .then((mt) => {
        if (!cancelled) setResolvedMountToken(mt);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [resolvedMountToken, cwd]);

  // Legacy srcDoc fallback only when no streaming mount is available (e.g. unsaved/offline tests)
  const useStreamingMount = Boolean(resolvedMountToken && cwd);
  const baseDoc = useMemo(() => (useStreamingMount ? "" : wrapHtmlDocument(code, theme)), [useStreamingMount, code, theme]);
  const bridgeScript = useMemo(() => (useStreamingMount ? "" : buildLinkBridgeScript(token)), [useStreamingMount, token]);
  const [srcDoc, setSrcDoc] = useState<string>(() => (useStreamingMount ? "" : injectBridgeScript(baseDoc, bridgeScript)));

  useEffect(() => {
    if (useStreamingMount) return;
    let cancelled = false;
    setSrcDoc(injectBridgeScript(baseDoc, bridgeScript));
    if (!cwd) return;
    void inlineLocalAssets(baseDoc, { cwd, path, extraRoots }, () => cancelled).then((inlined) => {
      if (!cancelled) setSrcDoc(injectBridgeScript(inlined, bridgeScript));
    });
    return () => {
      cancelled = true;
    };
  }, [useStreamingMount, baseDoc, bridgeScript, cwd, path, extraRoots]);

  useEffect(() => {
    if (useStreamingMount) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const rec = data as { type?: unknown; token?: unknown; href?: unknown };
      if (rec.type !== "autumnflow:html-link" || rec.token !== token || typeof rec.href !== "string") return;
      const href = rec.href.trim();
      if (!href) return;
      if (/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
        window.open(href, "_blank", "noopener,noreferrer");
        return;
      }
      if (cwd && fileLike(href, true)) {
        const target = resolveFileReference(href, { cwd, currentFilePath: path, extraRoots });
        if (target) {
          void openFile(target.cwd, target.path, { line: target.line, external: target.kind === "external" });
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [useStreamingMount, token, cwd, path, extraRoots]);

  const runSearch = useCallback(
    async (startOffset = 0, append = false) => {
      if (!cwd || !searchQuery.trim()) return;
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

  const streamingSrc = useMemo(() => {
    if (!resolvedMountToken) return "";
    const base =
      mode === "chunked"
        ? fsHtmlSliceUrl(resolvedMountToken, path, sliceOffset, SLICE_LENGTH)
        : fsPreviewUrl(resolvedMountToken, path);
    if (refreshKey === 0) return base;
    return `${base}${base.includes("?") ? "&" : "?"}_r=${refreshKey}`;
  }, [resolvedMountToken, mode, path, sliceOffset, refreshKey]);

  const canOpenDesktop = Boolean(cwd && window.autumnflow?.openPath);
  const canOpenInBrowser = Boolean(resolvedMountToken && window.autumnflow?.browser);
  const sizeLabel = formatBytes(totalBytes);
  const maxOffset = Math.max(0, totalBytes - SLICE_LENGTH);
  const pct = totalBytes > 0 ? Math.min(100, (sliceOffset / Math.max(1, totalBytes)) * 100) : 0;

  return (
    <div className="flex h-full flex-col bg-background">
      {/* Top Control Bar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2 min-w-0">
          <Globe className="h-3.5 w-3.5 shrink-0 text-primary/80" />
          <span className="truncate">
            {useStreamingMount
              ? mode === "chunked"
                ? "HTML 分段极速预览"
                : "HTML 原生流式预览"
              : "HTML 沙箱预览"}
          </span>
          {sizeLabel && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground shrink-0">
              {sizeLabel}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {useStreamingMount && (isHuge || totalBytes > 1024 * 1024) && (
            <div className="inline-flex items-center rounded border border-border bg-background/70 p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setMode("chunked")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors cursor-pointer inline-flex items-center gap-1",
                  mode === "chunked"
                    ? "bg-accent text-foreground font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
                title="按 256KB 分段渲染（100MB~2GB HTML 毫秒打开、60fps 流畅滚动）"
              >
                <Sparkles className="h-2.5 w-2.5" />
                <span>分段极速</span>
              </button>
              <button
                type="button"
                onClick={() => setMode("stream")}
                className={cn(
                  "rounded px-1.5 py-0.5 transition-colors cursor-pointer",
                  mode === "stream"
                    ? "bg-accent text-foreground font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
                title="Chromium 原生流式加载完整 HTML（适合 ≤20MB 交互页）"
              >
                完整原生
              </button>
            </div>
          )}

          {cwd && (
            <button
              type="button"
              onClick={() => setSearchOpen((v) => !v)}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors cursor-pointer",
                searchOpen ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
              )}
              title="在 2GB 文件内流式全文搜索"
            >
              <Search className="h-3 w-3" />
              <span>检索</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setRefreshKey((k) => k + 1)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            title="重新加载预览"
          >
            <RotateCcw className="h-3 w-3" />
            <span>刷新</span>
          </button>

          {canOpenInBrowser && resolvedMountToken && (
            <button
              type="button"
              onClick={() => {
                const fullUrl = new URL(fsPreviewUrl(resolvedMountToken, path), window.location.origin).toString();
                const studioState = useStudioStore.getState();
                const wb = useWorkbenchStore.getState();
                wb.openBrowserTab({
                  cwd: cwd ?? studioState.currentWorkspace,
                  conversationId: studioState.activeConversationId,
                  activeConversationId: studioState.activeConversationId,
                });
                void window.autumnflow?.browser
                  ?.open(fullUrl, {
                    newTab: true,
                    conversationId: studioState.activeConversationId,
                    cwd: cwd ?? studioState.currentWorkspace,
                  })
                  .then((snap) => {
                    if (snap?.activeTabId) {
                      const latestWb = useWorkbenchStore.getState();
                      latestWb.setConversationBrowserTab(
                        studioState.activeConversationId,
                        snap.activeTabId,
                        latestWb.activeWorkspaceKey,
                      );
                    }
                  })
                  .catch(() => {});
              }}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="在工作台内置浏览器标签页中打开（支持独立窗口与 Agent 操控）"
            >
              <Globe className="h-3 w-3" />
              <span className="hidden xl:inline">内置浏览器</span>
            </button>
          )}

          {canOpenDesktop && (
            <button
              type="button"
              onClick={() => {
                if (cwd) void window.autumnflow?.openPath?.(joinDesktopPath(cwd, path));
              }}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="使用系统默认应用打开"
            >
              <ExternalLink className="h-3 w-3" />
              <span>系统打开</span>
            </button>
          )}
        </div>
      </div>

      {/* Chunked Navigation Scrubber for 100MB–2GB HTML */}
      {useStreamingMount && mode === "chunked" && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-border bg-muted/10 px-3 text-[11px] text-muted-foreground">
          <button
            type="button"
            disabled={sliceOffset <= 0}
            onClick={() => setSliceOffset((o) => Math.max(0, o - SLICE_LENGTH))}
            className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
          >
            <ChevronLeft className="h-3 w-3" />
            <span>上一段</span>
          </button>
          <input
            type="range"
            min={0}
            max={1000}
            value={maxOffset > 0 ? Math.round((sliceOffset / maxOffset) * 1000) : 0}
            onChange={(e) => {
              const ratio = Number(e.target.value) / 1000;
              setSliceOffset(Math.floor(ratio * maxOffset));
            }}
            aria-label="HTML 分段浏览进度"
            className="flex-1 h-1.5 accent-primary cursor-pointer"
          />
          <button
            type="button"
            disabled={sliceOffset >= maxOffset}
            onClick={() => setSliceOffset((o) => Math.min(maxOffset, o + SLICE_LENGTH))}
            className="inline-flex items-center gap-0.5 rounded border border-border px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:opacity-40 cursor-pointer"
          >
            <span>下一段</span>
            <ChevronRight className="h-3 w-3" />
          </button>
          <span className="font-mono text-[10px] tabular-nums shrink-0">
            {pct.toFixed(1)}% · {formatBytes(sliceOffset)} / {sizeLabel}
          </span>
        </div>
      )}

      {/* Streaming Disk Search Drawer */}
      {searchOpen && cwd && (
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
              placeholder="输入关键词在磁盘流式检索整个大文件（支持 100MB~2GB）…"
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
            <div className="max-h-36 overflow-y-auto rounded-md border border-border bg-background divide-y divide-border/50">
              {matches.map((m, i) => (
                <button
                  key={`${m.offset}-${i}`}
                  type="button"
                  onClick={() => {
                    setMode("chunked");
                    setSliceOffset(Math.max(0, m.offset - 4096));
                  }}
                  className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-accent/60 cursor-pointer"
                >
                  <span className="font-mono text-[10px] text-primary shrink-0">
                    {formatBytes(m.offset)}
                  </span>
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

      {/* Sandboxed Streaming Iframe (opaque null origin -> zero cookie/DOM access to AutumnFlow) */}
      {useStreamingMount ? (
        <iframe
          key={`${resolvedMountToken}:${mode}:${sliceOffset}:${refreshKey}`}
          ref={iframeRef}
          title={path}
          src={streamingSrc}
          sandbox="allow-scripts allow-forms allow-modals"
          className="w-full flex-1 border-0 bg-background"
        />
      ) : (
        <iframe
          key={refreshKey}
          ref={iframeRef}
          title={path}
          srcDoc={srcDoc}
          sandbox="allow-scripts allow-forms allow-modals"
          className="w-full flex-1 border-0 bg-background"
        />
      )}
    </div>
  );
};

export default HtmlFilePreview;
