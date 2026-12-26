import React, { useEffect, useRef, useState } from "react";
import { ExternalLink, FileText, Film, Volume2, ZoomIn, ZoomOut } from "lucide-react";
import type { EditorTab } from "@/stores/useWorkbenchStore";
import { isAudioFile, isPdfFile, isSvgFile, isVideoFile } from "@/lib/file-kinds";
import { cn } from "@/lib/utils";

export interface MediaFilePreviewProps {
  tab: EditorTab;
  cwd: string | null;
}

type BackdropMode = "checker" | "dark" | "light";

function formatBytes(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function joinDesktopPath(cwd: string, rel: string): string {
  const sep = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const cleanBase = cwd.replace(/[\\/]+$/, "");
  const cleanRel = rel.replace(/^[\\/]+/, "").split("/").join(sep);
  return `${cleanBase}${sep}${cleanRel}`;
}

export const MediaFilePreview: React.FC<MediaFilePreviewProps> = ({ tab, cwd }) => {
  const svg = isSvgFile(tab.path);
  const pdf = isPdfFile(tab.path);
  const video = isVideoFile(tab.path);
  const audio = isAudioFile(tab.path);
  const [svgUrl, setSvgUrl] = useState<string>("");
  const [zoom, setZoom] = useState<number | "fit">("fit");
  const [backdrop, setBackdrop] = useState<BackdropMode>("checker");
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  useEffect(() => {
    if (!svg) {
      setSvgUrl("");
      return;
    }
    if (typeof URL.createObjectURL !== "function") return;
    const blob = new Blob([tab.text], { type: "image/svg+xml" });
    const nextUrl = URL.createObjectURL(blob);
    setSvgUrl(nextUrl);
    return () => {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(nextUrl);
      }
    };
  }, [svg, tab.text]);

  useEffect(() => {
    setDimensions(null);
    setZoom("fit");
    panRef.current = null;
    setDragging(false);
  }, [tab.id]);

  useEffect(() => {
    if (video || audio || pdf) return;
    const container = viewportRef.current;
    if (!container) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (e.deltaY === 0) return;
      const step = e.deltaY < 0 ? 15 : -15;
      setZoom((prev) => {
        const base = prev === "fit" ? 100 : prev;
        return Math.max(25, Math.min(400, base + step));
      });
    };
    container.addEventListener("wheel", onWheel, { passive: false });
    return () => container.removeEventListener("wheel", onWheel);
  }, [video, audio, pdf, tab.id]);

  const effectiveUrl = svg ? svgUrl : (tab.mediaUrl ?? "");
  const canOpenDesktop = Boolean(cwd && window.autumnflow?.openPath);
  const sizeLabel = formatBytes(tab.fileSize);

  if (video || audio) {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            {video ? <Film className="h-3.5 w-3.5 text-primary/80" /> : <Volume2 className="h-3.5 w-3.5 text-primary/80" />}
            <span>{video ? "流式视频播放（支持 2GB Range 拖拽）" : "流式音频播放"}</span>
            {sizeLabel && <span className="font-mono text-muted-foreground/80">· {sizeLabel}</span>}
          </span>
          {canOpenDesktop && (
            <button
              type="button"
              onClick={() => {
                if (cwd) void window.autumnflow?.openPath?.(joinDesktopPath(cwd, tab.path));
              }}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="使用系统默认应用打开"
            >
              <ExternalLink className="h-3 w-3" />
              <span>系统打开</span>
            </button>
          )}
        </div>
        <div className="flex flex-1 items-center justify-center p-6 bg-muted/10">
          {effectiveUrl ? (
            video ? (
              <video
                src={effectiveUrl}
                controls
                preload="metadata"
                className="max-h-full max-w-full rounded-lg border border-border bg-background shadow-sm"
              />
            ) : (
              <div className="w-full max-w-lg rounded-xl border border-border bg-card p-6 space-y-3 shadow-sm">
                <div className="truncate font-mono text-xs text-muted-foreground">{tab.path}</div>
                <audio src={effectiveUrl} controls preload="metadata" className="w-full" />
              </div>
            )
          ) : (
            <div className="text-xs text-muted-foreground">媒体流不可用</div>
          )}
        </div>
      </div>
    );
  }

  if (pdf) {
    return (
      <div className="flex h-full flex-col bg-background">
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <FileText className="h-3.5 w-3.5 text-primary/80" />
            <span>PDF 文档预览</span>
            {sizeLabel && <span className="font-mono text-muted-foreground/80">· {sizeLabel}</span>}
          </span>
          {canOpenDesktop && (
            <button
              type="button"
              onClick={() => {
                if (cwd) void window.autumnflow?.openPath?.(joinDesktopPath(cwd, tab.path));
              }}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="使用系统默认应用打开"
            >
              <ExternalLink className="h-3 w-3" />
              <span>系统打开</span>
            </button>
          )}
        </div>
        {effectiveUrl ? (
          <iframe src={effectiveUrl} title={tab.path} className="w-full flex-1 border-0 bg-muted/20" />
        ) : (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            PDF 资源不可用
          </div>
        )}
      </div>
    );
  }

  const numericZoom = zoom === "fit" ? 100 : zoom;
  const stepZoom = (delta: number) => {
    const next = Math.max(25, Math.min(400, numericZoom + delta));
    setZoom(next);
  };

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
        <div className="flex items-center gap-2 min-w-0">
          <span>{svg ? "SVG 矢量预览" : "图片预览"}</span>
          {dimensions && (
            <span className="font-mono text-muted-foreground/80">
              {dimensions.w} × {dimensions.h}
            </span>
          )}
          {sizeLabel && <span className="font-mono text-muted-foreground/80 hidden sm:inline">· {sizeLabel}</span>}
        </div>
        <div className="flex items-center gap-1">
          <div className="inline-flex items-center rounded border border-border bg-background/70 p-0.5 mr-1">
            {(
              [
                { id: "checker", label: "网格" },
                { id: "dark", label: "深色" },
                { id: "light", label: "浅色" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setBackdrop(opt.id)}
                className={cn(
                  "rounded px-1.5 py-0.5 text-[10px] transition-colors cursor-pointer",
                  backdrop === opt.id
                    ? "bg-accent text-foreground font-medium"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => stepZoom(-25)}
            className="rounded p-1 hover:bg-accent hover:text-foreground cursor-pointer"
            title="缩小"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom("fit")}
            className={cn(
              "rounded px-1.5 py-0.5 font-mono text-[10px] cursor-pointer",
              zoom === "fit" ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
            )}
            title="适应窗口"
          >
            {zoom === "fit" ? "适应" : `${zoom}%`}
          </button>
          <button
            type="button"
            onClick={() => setZoom(100)}
            className={cn(
              "rounded px-1.5 py-0.5 font-mono text-[10px] cursor-pointer",
              zoom === 100 ? "bg-accent text-foreground" : "hover:bg-accent hover:text-foreground",
            )}
            title="原始尺寸 100%"
          >
            1:1
          </button>
          <button
            type="button"
            onClick={() => stepZoom(25)}
            className="rounded p-1 hover:bg-accent hover:text-foreground cursor-pointer"
            title="放大"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          {canOpenDesktop && (
            <button
              type="button"
              onClick={() => {
                if (cwd) void window.autumnflow?.openPath?.(joinDesktopPath(cwd, tab.path));
              }}
              className="ml-1 inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
              title="使用系统默认应用打开"
            >
              <ExternalLink className="h-3 w-3" />
              <span>系统打开</span>
            </button>
          )}
        </div>
      </div>

      <div
        ref={viewportRef}
        style={
          backdrop === "checker"
            ? undefined
            : { colorScheme: backdrop, backgroundColor: "Canvas" }
        }
        onPointerDown={(e) => {
          if (zoom === "fit" || e.button !== 0) return;
          const el = viewportRef.current;
          if (!el) return;
          panRef.current = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            scrollLeft: el.scrollLeft,
            scrollTop: el.scrollTop,
          };
          el.setPointerCapture(e.pointerId);
          setDragging(true);
        }}
        onPointerMove={(e) => {
          const pan = panRef.current;
          const el = viewportRef.current;
          if (!pan || !el || pan.pointerId !== e.pointerId) return;
          el.scrollLeft = pan.scrollLeft - (e.clientX - pan.startX);
          el.scrollTop = pan.scrollTop - (e.clientY - pan.startY);
        }}
        onPointerUp={(e) => {
          const pan = panRef.current;
          const el = viewportRef.current;
          if (!pan || pan.pointerId !== e.pointerId) return;
          panRef.current = null;
          setDragging(false);
          if (el?.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        }}
        onPointerCancel={(e) => {
          const pan = panRef.current;
          const el = viewportRef.current;
          if (!pan || pan.pointerId !== e.pointerId) return;
          panRef.current = null;
          setDragging(false);
          if (el?.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
        }}
        className={cn(
          "flex-1 overflow-auto flex items-center justify-center p-6 select-none",
          zoom !== "fit" && (dragging ? "cursor-grabbing" : "cursor-grab"),
          backdrop === "checker" &&
            "bg-[linear-gradient(45deg,rgba(128,128,128,0.08)_25%,transparent_25%,transparent_75%,rgba(128,128,128,0.08)_75%),linear-gradient(45deg,rgba(128,128,128,0.08)_25%,transparent_25%,transparent_75%,rgba(128,128,128,0.08)_75%)] bg-[length:20px_20px] bg-[position:0_0,10px_10px]",
        )}
      >
        {effectiveUrl ? (
          <img
            src={effectiveUrl}
            alt={tab.path}
            draggable={false}
            onDoubleClick={() => setZoom((prev) => (prev === "fit" ? 100 : "fit"))}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDimensions({ w: img.naturalWidth, h: img.naturalHeight });
              }
            }}
            style={
              zoom === "fit"
                ? undefined
                : { width: dimensions ? `${Math.round((dimensions.w * zoom) / 100)}px` : `${zoom}%`, maxWidth: "none", maxHeight: "none" }
            }
            className={cn(
              "rounded border border-border/40 shadow-sm object-contain",
              zoom === "fit" && "max-h-full max-w-full",
            )}
          />
        ) : (
          <div className="text-xs text-muted-foreground">图片资源不可用</div>
        )}
      </div>
    </div>
  );
};

export default MediaFilePreview;
