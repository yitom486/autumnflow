import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import {
  Maximize2,
  Minimize2,
  ZoomIn,
  ZoomOut,
  RotateCcw,
  Copy,
  Check,
  Download,
  Layers,
  ArrowRightLeft,
  GitCommit,
  Grid,
  Calendar,
  Sparkles,
  SunMedium,
  Moon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useThemeStore, THEMES } from "@/stores/useThemeStore";
import { MindmapDiagramSvg, type DiagramFolding } from "./InteractiveDiagram";
import {
  ACCENT_MAP,
  type AccentColor,
  type DiagramType,
  type EditorialDiagramCardProps,
} from "./diagrams/editorial-diagram-theme";
import { ArchitectureDiagramSvg } from "./diagrams/ArchitectureDiagramSvg";
import { FlowchartDiagramSvg, SequenceDiagramSvg } from "./diagrams/SequenceFlowDiagramsSvg";
import { QuadrantDiagramSvg, TimelineDiagramSvg } from "./diagrams/QuadrantTimelineDiagramsSvg";

export type { AccentColor, DiagramType, EditorialDiagramCardProps };

const DIAGRAM_TYPE_META: Record<
  DiagramType,
  { label: string; icon: React.FC<{ className?: string }> }
> = {
  architecture: { label: "系统架构分层", icon: Layers },
  mindmap: { label: "交互式思维导图", icon: Layers },
  sequence: { label: "交互时序图", icon: ArrowRightLeft },
  flowchart: { label: "流程与状态机", icon: GitCommit },
  quadrant: { label: "四象限决策矩阵", icon: Grid },
  timeline: { label: "演进里程碑", icon: Calendar },
};

export const EditorialDiagramCard: React.FC<EditorialDiagramCardProps> = ({
  title,
  diagramType,
  description,
  theme: preferredTheme,
  accent = "emerald",
  data,
}) => {
  const [zoom, setZoom] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const sourceKey = JSON.stringify(data);
  useEffect(() => {
    setCollapsed(new Set());
  }, [sourceKey, diagramType]);
  const folding: DiagramFolding = {
    collapsed,
    toggle: (id) =>
      setCollapsed((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
  };
  const containerRef = useRef<HTMLDivElement>(null);
  const fullscreenButtonRef = useRef<HTMLButtonElement>(null);

  const appTheme = useThemeStore((s) => s.theme);
  const isAppDark = THEMES[appTheme]?.isDark ?? true;
  const [cardTheme, setCardTheme] = useState<"auto" | "light" | "dark">(
    preferredTheme === "light" ? "light" : preferredTheme === "dark" ? "dark" : "auto"
  );
  const effectiveIsDark = cardTheme === "auto" ? isAppDark : cardTheme === "dark";

  const handleToggleTheme = () => {
    setCardTheme((prev) => {
      const currentDark = prev === "auto" ? isAppDark : prev === "dark";
      return currentDark ? "light" : "dark";
    });
  };

  useEffect(() => {
    if (!isFullscreen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    fullscreenButtonRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setIsFullscreen(false);
      } else if (event.key === "Tab") {
        const dialog = containerRef.current?.closest('[role="dialog"]');
        const buttons = Array.from(
          dialog?.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]') || []
        );
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (
          buttons.length &&
          (index < 0 || (event.shiftKey ? index === 0 : index === buttons.length - 1))
        ) {
          event.preventDefault();
          buttons[event.shiftKey ? buttons.length - 1 : 0].focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKey);
      requestAnimationFrame(() => fullscreenButtonRef.current?.focus());
    };
  }, [isFullscreen]);

  const accentStyles = ACCENT_MAP[accent] || ACCENT_MAP.emerald;
  const meta = DIAGRAM_TYPE_META[diagramType] || DIAGRAM_TYPE_META.architecture;
  const Icon = meta.icon;

  const handleCopySvg = () => {
    if (!containerRef.current) return;
    const svgEl = containerRef.current.querySelector("svg");
    if (!svgEl) return;
    navigator.clipboard.writeText(svgEl.outerHTML).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleDownloadSvg = () => {
    if (!containerRef.current) return;
    const svgEl = containerRef.current.querySelector("svg");
    if (!svgEl) return;
    const blob = new Blob([svgEl.outerHTML], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title.toLowerCase().replace(/\s+/g, "-")}-${diagramType}.svg`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const card = (
    <div
      data-editorial-diagram={diagramType}
      role={isFullscreen ? "dialog" : undefined}
      aria-modal={isFullscreen ? true : undefined}
      aria-label={isFullscreen ? `${title} 全屏预览` : undefined}
      className={cn(
        "my-3.5 rounded-xl border border-border/70 overflow-hidden shadow-sm transition-all duration-200",
        effectiveIsDark
          ? "dark bg-card/95 text-card-foreground"
          : "light bg-card text-card-foreground shadow-xs",
        isFullscreen
          ? "fixed inset-4 z-[100] flex flex-col bg-background/95 backdrop-blur-md shadow-2xl border-border"
          : ""
      )}
    >
      {/* 顶部 Editorial Header */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-muted/30 border-b border-border/50 text-xs">
        <div className="flex items-center gap-2 min-w-0 flex-1 mr-2">
          <div className={cn("p-1 rounded-md shrink-0", accentStyles.bg)}>
            <Icon className={cn("w-3.5 h-3.5", accentStyles.text)} />
          </div>
          <span className="font-semibold text-foreground truncate min-w-0" title={title}>
            {title}
          </span>
          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono tracking-tight bg-secondary/80 text-muted-foreground border border-border/40 shrink-0 whitespace-nowrap">
            {meta.label}
          </span>
          <span className="flex items-center gap-1 text-[10px] text-muted-foreground font-mono shrink-0 whitespace-nowrap">
            <Sparkles className="w-2.5 h-2.5 text-muted-foreground/70" />
            editorial
          </span>
        </div>

        {/* 交互工具条 */}
        <div className="flex items-center gap-1 text-muted-foreground">
          <button
            type="button"
            onClick={handleToggleTheme}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title={effectiveIsDark ? "切换为浅色主题 (当前: 深色)" : "切换为深色主题 (当前: 浅色)"}
            aria-label={effectiveIsDark ? "切换为浅色主题" : "切换为深色主题"}
          >
            {effectiveIsDark ? (
              <SunMedium className="w-3.5 h-3.5 text-warning" />
            ) : (
              <Moon className="w-3.5 h-3.5 text-primary" />
            )}
          </button>
          <div className="w-[1px] h-3 bg-border/60 mx-1" />
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(z + 0.15, 2.0))}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title="放大"
            aria-label="放大"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(z - 0.15, 0.6))}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title="缩小"
            aria-label="缩小"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          {zoom !== 1 && (
            <button
              type="button"
              onClick={() => setZoom(1)}
              className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors text-[10px] font-mono"
              title="重置缩放"
              aria-label="重置缩放"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          )}
          <div className="w-[1px] h-3 bg-border/60 mx-1" />
          <button
            type="button"
            onClick={handleCopySvg}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title="复制 SVG 源码"
            aria-label="复制 SVG 源码"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-success" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={handleDownloadSvg}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title="下载 SVG 矢量文件"
            aria-label="下载 SVG"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            ref={fullscreenButtonRef}
            onClick={() => setIsFullscreen(!isFullscreen)}
            className="p-1 rounded hover:text-foreground hover:bg-muted/80 transition-colors"
            title={isFullscreen ? "退出全屏" : "全屏放大"}
            aria-label={isFullscreen ? "退出全屏" : "全屏放大"}
          >
            {isFullscreen ? (
              <Minimize2 className="w-3.5 h-3.5" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {description && (
        <div className="px-4 py-1.5 text-xs text-muted-foreground border-b border-border/30 bg-muted/10">
          {description}
        </div>
      )}

      {/* SVG 矢量图表画布区域 */}
      <div
        ref={containerRef}
        className={cn(
          "relative overflow-auto p-4 select-none transition-colors",
          effectiveIsDark ? "bg-background/95" : "bg-muted/15",
          isFullscreen ? "flex-1 min-h-[500px]" : "min-h-[280px]"
        )}
      >
        <div
          style={{
            transform: `scale(${zoom})`,
            transformOrigin: "top center",
            transition: "transform 0.15s ease-out",
          }}
          className="w-fit min-w-full flex justify-center py-1 mx-auto"
        >
          {diagramType === "architecture" && (
            <ArchitectureDiagramSvg
              data={data}
              accent={accent}
              isDark={effectiveIsDark}
              folding={folding}
            />
          )}
          {diagramType === "sequence" && (
            <SequenceDiagramSvg data={data} accent={accent} isDark={effectiveIsDark} />
          )}
          {diagramType === "flowchart" && (
            <FlowchartDiagramSvg
              data={data}
              accent={accent}
              isDark={effectiveIsDark}
              folding={folding}
            />
          )}
          {diagramType === "mindmap" && (
            <MindmapDiagramSvg
              data={data}
              color={accentStyles.stroke}
              isDark={effectiveIsDark}
              folding={folding}
            />
          )}
          {diagramType === "quadrant" && (
            <QuadrantDiagramSvg data={data} accent={accent} isDark={effectiveIsDark} />
          )}
          {diagramType === "timeline" && (
            <TimelineDiagramSvg data={data} accent={accent} isDark={effectiveIsDark} />
          )}
        </div>
      </div>
    </div>
  );
  // Chat turns may create transformed/contained stacking contexts. Fullscreen
  // must escape them so the app header cannot cover its exit button.
  return isFullscreen ? createPortal(card, document.body) : card;
};
