/**
 * AutumnFlow custom SVG (48 KiB + Copy/Export) visual renderer layered over
 * `@yitom/genui-react`. (`Heatmap` is lazy-loaded via `gen-ui-heatmap.tsx`.)
 */
import React, { useId, useMemo, useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { sanitizeInlineSvg } from "./gen-ui-svg-sanitize";
import { asNum, asStr } from "./gen-ui-primitives";

export const SvgVisualView: React.FC<{ props: Record<string, unknown> }> = ({ props }) => {
  const reactId = useId();
  const [copied, setCopied] = useState(false);
  const rawSvg = asStr(props.svg ?? props.content);
  const title = asStr(props.title);
  const caption = asStr(props.caption);
  const maxHeight = Math.max(64, Math.min(640, asNum(props.maxHeight, 360)));

  const sanitized = useMemo(
    () => sanitizeInlineSvg(rawSvg, { idPrefix: `gsvg${reactId}` }),
    [rawSvg, reactId],
  );

  if (!sanitized.ok) {
    return (
      <div className="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
        矢量图已拦截：{sanitized.reason}
      </div>
    );
  }

  const handleCopy = () => {
    navigator.clipboard?.writeText(sanitized.svg).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const handleDownload = () => {
    const blob = new Blob([sanitized.svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const safeName = (title || "visual").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 48) || "visual";
    a.href = url;
    a.download = `${safeName}.svg`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <figure className="space-y-1.5 rounded-xl border border-border/60 bg-card/60 p-3">
      <div className="flex items-center justify-between gap-2">
        {title ? (
          <figcaption className="truncate text-xs font-medium text-foreground">{title}</figcaption>
        ) : (
          <span />
        )}
        <div className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
          <button
            type="button"
            onClick={handleCopy}
            title="复制 SVG 源码"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            {copied ? <Check className="size-3 text-success" /> : <Copy className="size-3" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            title="导出 SVG 文件"
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-muted hover:text-foreground"
          >
            <Download className="size-3" />
            <span>导出</span>
          </button>
        </div>
      </div>
      <div
        data-slot="gen-ui-svg-canvas"
        className="flex w-full items-center justify-center overflow-hidden [&_svg]:max-h-full [&_svg]:w-full"
        style={{ maxHeight }}
        dangerouslySetInnerHTML={{ __html: sanitized.svg }}
      />
      {caption && <p className="text-[11px] text-muted-foreground">{caption}</p>}
    </figure>
  );
};
