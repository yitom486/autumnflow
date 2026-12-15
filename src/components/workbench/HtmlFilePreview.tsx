import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { ExternalLink, Globe, RotateCcw } from "lucide-react";
import { fileLike, resolveFileReference } from "@/lib/file-references";
import { fsRead, fsReadRaw } from "@/lib/fs-api";
import { openFile } from "@/lib/workbench-actions";
import { useThemeStore } from "@/stores/useThemeStore";

export interface HtmlFilePreviewProps {
  code: string;
  cwd: string | null;
  path: string;
  extraRoots?: readonly string[];
}

const MAX_INLINED_ASSET_BYTES = 8 * 1024 * 1024;
const LOCAL_CSS_RE = /<link\b([^>]*\brel\s*=\s*["']?stylesheet["']?[^>]*)>/gi;
const LOCAL_IMG_RE = /<img\b([^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*)>/gi;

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
    :root {
      color-scheme: ${isDark ? "dark" : "light"};
    }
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
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${bridgeScript}</body>`);
  }
  if (/<\/html>/i.test(html)) {
    return html.replace(/<\/html>/i, `${bridgeScript}</html>`);
  }
  return `${html}\n${bridgeScript}`;
}

async function inlineLocalAssets(
  html: string,
  ctx: { cwd: string; path: string; extraRoots?: readonly string[] },
  isCancelled: () => boolean,
): Promise<string> {
  let budget = 0;
  let out = html;

  const cssMatches = Array.from(out.matchAll(LOCAL_CSS_RE));
  for (const match of cssMatches) {
    if (isCancelled()) return out;
    const attrs = match[1] ?? "";
    const href = extractAttr(attrs, "href");
    if (!href || isRemoteOrDataUrl(href)) continue;
    const target = resolveFileReference(href, {
      cwd: ctx.cwd,
      currentFilePath: ctx.path,
      extraRoots: ctx.extraRoots,
    });
    if (!target) continue;
    try {
      const f = await fsRead(target.cwd, target.path);
      if (isCancelled()) return out;
      if (budget + f.size > MAX_INLINED_ASSET_BYTES) continue;
      budget += f.size;
      const safeCss = f.text.replace(/<\/style>/gi, "<\\/style>");
      out = out.replace(match[0], `<style>${safeCss}</style>`);
    } catch {
      // Keep original tag if stylesheet cannot be loaded locally.
    }
  }

  const imgMatches = Array.from(out.matchAll(LOCAL_IMG_RE));
  for (const match of imgMatches) {
    if (isCancelled()) return out;
    const src = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!src || isRemoteOrDataUrl(src)) continue;
    const target = resolveFileReference(src, {
      cwd: ctx.cwd,
      currentFilePath: ctx.path,
      extraRoots: ctx.extraRoots,
    });
    if (!target) continue;
    try {
      const raw = await fsReadRaw(target.cwd, target.path);
      if (isCancelled()) return out;
      if (budget + raw.size > MAX_INLINED_ASSET_BYTES) continue;
      budget += raw.size;
      const dataUrl = await blobToDataUrl(raw.blob);
      if (isCancelled()) return out;
      const replacedTag = match[0].replace(src, dataUrl);
      out = out.replace(match[0], replacedTag);
    } catch {
      // Keep original tag if asset cannot be loaded locally.
    }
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
}) => {
  const theme = useThemeStore((s) => s.theme);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const token = useId();
  const [refreshKey, setRefreshKey] = useState(0);
  const baseDoc = useMemo(() => wrapHtmlDocument(code, theme), [code, theme]);
  const bridgeScript = useMemo(() => buildLinkBridgeScript(token), [token]);
  const [srcDoc, setSrcDoc] = useState<string>(() => injectBridgeScript(baseDoc, bridgeScript));

  useEffect(() => {
    let cancelled = false;
    setSrcDoc(injectBridgeScript(baseDoc, bridgeScript));
    if (!cwd) return;

    void inlineLocalAssets(baseDoc, { cwd, path, extraRoots }, () => cancelled).then((inlined) => {
      if (!cancelled) {
        setSrcDoc(injectBridgeScript(inlined, bridgeScript));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [baseDoc, bridgeScript, cwd, path, extraRoots]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data: unknown = event.data;
      if (!data || typeof data !== "object") return;
      const rec = data as { type?: unknown; token?: unknown; href?: unknown };
      if (rec.type !== "autumnflow:html-link" || rec.token !== token || typeof rec.href !== "string") {
        return;
      }
      const href = rec.href.trim();
      if (!href) return;
      if (/^(?:https?:\/\/|mailto:|tel:)/i.test(href)) {
        window.open(href, "_blank", "noopener,noreferrer");
        return;
      }
      if (cwd && fileLike(href, true)) {
        const target = resolveFileReference(href, {
          cwd,
          currentFilePath: path,
          extraRoots,
        });
        if (target) {
          void openFile(target.cwd, target.path, {
            line: target.line,
            external: target.kind === "external",
          });
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [token, cwd, path, extraRoots]);

  const canOpenDesktop = Boolean(cwd && window.autumnflow?.openPath);

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-border bg-muted/20 px-3 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <Globe className="h-3.5 w-3.5 text-primary/80" />
          <span>HTML 沙箱预览</span>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setRefreshKey((k) => k + 1)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 hover:bg-accent hover:text-foreground transition-colors cursor-pointer"
            title="重新加载预览"
          >
            <RotateCcw className="h-3 w-3" />
            <span>刷新</span>
          </button>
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
      <iframe
        key={refreshKey}
        ref={iframeRef}
        title={path}
        srcDoc={srcDoc}
        sandbox="allow-scripts allow-forms allow-modals"
        className="w-full flex-1 border-0 bg-background"
      />
    </div>
  );
};

export default HtmlFilePreview;
