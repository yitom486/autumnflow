import React, { useEffect, useId, useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  Eye,
  Maximize2,
  Minimize2,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useThemeStore } from "@/stores/useThemeStore";
import { compileReactArtifactSource } from "../../../shared/react-artifact-compiler";
import tailwindUrl from "@tailwindcss/browser?url";
import reactUrl from "../../../node_modules/preview-react/umd/react.production.min.js?url";
import reactDomUrl from "../../../node_modules/preview-react-dom/umd/react-dom.production.min.js?url";

export interface ReactArtifactCardProps {
  code: string;
  template?: "react" | "html";
  title?: string;
  description?: string;
  defaultTab?: "preview" | "code";
  className?: string;
}

interface HostThemePalette {
  isDark: boolean;
  bg: string;
  fg: string;
  card: string;
  muted: string;
  mutedFg: string;
  border: string;
  primary: string;
  primaryFg: string;
  signal: string;
  success: string;
  warning: string;
  destructive: string;
}

function readHostThemePalette(themeId: string): HostThemePalette {
  const isDark = themeId !== "light";
  const fallback: HostThemePalette = isDark
    ? {
        isDark: true,
        bg: "hsl(220 14% 7%)",
        fg: "hsl(210 20% 96%)",
        card: "hsl(220 14% 10%)",
        muted: "hsl(220 12% 16%)",
        mutedFg: "hsl(215 12% 65%)",
        border: "hsl(220 12% 20%)",
        primary: "hsl(210 90% 62%)",
        primaryFg: "hsl(220 14% 7%)",
        signal: "hsl(195 90% 56%)",
        success: "hsl(152 62% 48%)",
        warning: "hsl(38 92% 58%)",
        destructive: "hsl(0 84% 62%)",
      }
    : {
        isDark: false,
        bg: "hsl(0 0% 100%)",
        fg: "hsl(220 14% 12%)",
        card: "hsl(220 14% 98%)",
        muted: "hsl(220 12% 94%)",
        mutedFg: "hsl(220 10% 45%)",
        border: "hsl(220 12% 88%)",
        primary: "hsl(220 84% 52%)",
        primaryFg: "hsl(0 0% 100%)",
        signal: "hsl(200 84% 48%)",
        success: "hsl(152 60% 38%)",
        warning: "hsl(38 88% 46%)",
        destructive: "hsl(0 78% 52%)",
      };

  if (typeof window === "undefined" || typeof document === "undefined") return fallback;
  const styles = getComputedStyle(document.documentElement);
  const hslVar = (name: string, fb: string) => {
    const raw = styles.getPropertyValue(name).trim();
    return raw ? `hsl(${raw})` : fb;
  };
  return {
    isDark: document.documentElement.classList.contains("dark") || isDark,
    bg: hslVar("--background", fallback.bg),
    fg: hslVar("--foreground", fallback.fg),
    card: hslVar("--card", fallback.card),
    muted: hslVar("--muted", fallback.muted),
    mutedFg: hslVar("--muted-foreground", fallback.mutedFg),
    border: hslVar("--border", fallback.border),
    primary: hslVar("--primary", fallback.primary),
    primaryFg: hslVar("--primary-foreground", fallback.primaryFg),
    signal: hslVar("--signal", fallback.signal),
    success: hslVar("--success", fallback.success),
    warning: hslVar("--warning", fallback.warning),
    destructive: hslVar("--destructive", fallback.destructive),
  };
}

function buildThemeStyleBlock(palette: HostThemePalette): string {
  return `
  <style type="text/tailwindcss">
    @custom-variant dark (&:where(.dark, .dark *));
    @theme {
      --color-background: ${palette.bg};
      --color-foreground: ${palette.fg};
      --color-card: ${palette.card};
      --color-muted: ${palette.muted};
      --color-muted-foreground: ${palette.mutedFg};
      --color-border: ${palette.border};
      --color-primary: ${palette.primary};
      --color-primary-foreground: ${palette.primaryFg};
      --color-success: ${palette.success};
      --color-warning: ${palette.warning};
      --color-destructive: ${palette.destructive};
    }
  </style>
  <script src="${tailwindUrl}"></script>
  <style>
    :root {
      color-scheme: ${palette.isDark ? "dark" : "light"};
      --bg: ${palette.bg};
      --fg: ${palette.fg};
      --surface: ${palette.card};
      --card: ${palette.card};
      --muted: ${palette.muted};
      --muted-fg: ${palette.mutedFg};
      --border: ${palette.border};
      --primary: ${palette.primary};
      --primary-fg: ${palette.primaryFg};
      --signal: ${palette.signal};
      --success: ${palette.success};
      --warning: ${palette.warning};
      --danger: ${palette.destructive};
      --radius: 10px;
    }
    * { box-sizing: border-box; }
    html, body {
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 0;
      padding: 0;
      min-height: 100%;
      overflow-x: hidden;
    }
    body { padding: 14px; font-size: 13.5px; line-height: 1.55; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; }
    .kpi { background: var(--muted); border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .btn-primary { background: var(--primary); color: var(--primary-fg); border: 1px solid var(--primary); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
    .badge { display: inline-flex; align-items: center; border: 1px solid var(--border); border-radius: 999px; padding: 2px 8px; font-size: 11px; color: var(--muted-fg); }
  </style>`;
}

function escapeInlineScript(js: string): string {
  return js.replace(/<\/script/gi, "<\\/script");
}

function buildHtmlSandboxSrcDoc(code: string, palette: HostThemePalette, mountId: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN" class="${palette.isDark ? "dark" : ""}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildThemeStyleBlock(palette)}
  <script>
    window.addEventListener("error", function(ev) {
      try { parent.postMessage({ mountId: ${JSON.stringify(mountId)}, type: "artifact-error", value: String(ev.message || "运行时错误") }, "*"); } catch (e) {}
    });
    window.addEventListener("load", function() {
      try { parent.postMessage({ mountId: ${JSON.stringify(mountId)}, type: "artifact-react-ready", value: 1 }, "*"); } catch (e) {}
    });
  </script>
</head>
<body>
${code}
</body>
</html>`;
}

function buildPrecompiledReactSrcDoc(
  compiledJs: string,
  inferredComponentName: string | null,
  palette: HostThemePalette,
  mountId: string,
): string {
  const safeCompiled = escapeInlineScript(compiledJs);
  const safeMountId = JSON.stringify(mountId);
  const inferredReturn =
    inferredComponentName && /^[A-Z][A-Za-z0-9_]*$/.test(inferredComponentName)
      ? `(typeof ${inferredComponentName} !== 'undefined' ? ${inferredComponentName} : null)`
      : "null";

  return `<!DOCTYPE html>
<html lang="zh-CN" class="${palette.isDark ? "dark" : ""}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildThemeStyleBlock(palette)}
  <script src="${reactUrl}"></script>
  <script src="${reactDomUrl}"></script>
</head>
<body>
  <div id="root"></div>
  <script>
    (function() {
      var mountId = ${safeMountId};
      function reportError(err) {
        var msg = err && err.message ? err.message : String(err || "运行失败");
        try { parent.postMessage({ mountId: mountId, type: "artifact-error", value: msg.slice(0, 300) }, "*"); } catch (e) {}
        var rootEl = document.getElementById("root");
        if (rootEl) {
          rootEl.innerHTML = "";
          var pre = document.createElement("pre");
          pre.style.cssText = "padding:10px;border-radius:8px;border:1px solid var(--danger);color:var(--danger);font-size:12px;white-space:pre-wrap;";
          pre.textContent = "运行时错误: " + msg;
          rootEl.appendChild(pre);
        }
      }
      window.onerror = function(msg) { reportError(msg); return false; };
      try {
        var React = window.React;
        var ReactDOM = window.ReactDOM;
        if (!React || !ReactDOM) throw new Error("React 运行时加载失败");
        var jsxRuntime = {
          jsx: function(type, props, key) {
            var next = props ? Object.assign({}, props) : {};
            if (key !== undefined) next.key = key;
            var children = next.children;
            delete next.children;
            return children === undefined ? React.createElement(type, next) : React.createElement(type, next, children);
          },
          jsxs: function(type, props, key) { return jsxRuntime.jsx(type, props, key); },
          Fragment: React.Fragment
        };
        var modules = {
          "react": React,
          "react/jsx-runtime": jsxRuntime,
          "react-dom": ReactDOM,
          "react-dom/client": ReactDOM
        };
        var requireFn = function(name) {
          if (!Object.prototype.hasOwnProperty.call(modules, name)) {
            throw new Error("不支持的沙箱模块: " + name);
          }
          return modules[name];
        };
        var moduleObj = { exports: {} };
        var fn = new Function(
          "require", "module", "exports", "React",
          "useState", "useEffect", "useRef", "useMemo", "useCallback", "useReducer", "useContext", "Fragment",
          ${JSON.stringify(safeCompiled)} + "\\n;return (module.exports && (module.exports.default || (typeof module.exports === 'function' ? module.exports : null))) || (typeof App !== 'undefined' ? App : null) || ${inferredReturn};"
        );
        var Resolved = fn(
          requireFn, moduleObj, moduleObj.exports, React,
          React.useState, React.useEffect, React.useRef, React.useMemo, React.useCallback, React.useReducer, React.useContext, React.Fragment
        );
        var Comp = typeof Resolved === "function" ? Resolved : (moduleObj.exports && (moduleObj.exports.default || moduleObj.exports));
        if (typeof Comp !== "function") {
          throw new Error("未找到可渲染的默认 React 组件（请 export default function App()）");
        }
        function ReadyShell() {
          React.useEffect(function() {
            var sent = false;
            function sendReady() {
              if (sent) return;
              sent = true;
              try { parent.postMessage({ mountId: mountId, type: "artifact-react-ready", value: 1 }, "*"); } catch (e) {}
            }
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(function() { requestAnimationFrame(sendReady); });
            }
            var t = setTimeout(sendReady, 120);
            return function() { sent = true; clearTimeout(t); };
          }, []);
          return React.createElement(Comp);
        }
        var container = document.getElementById("root");
        if (typeof ReactDOM.createRoot === "function") {
          ReactDOM.createRoot(container).render(React.createElement(ReadyShell));
        } else {
          ReactDOM.render(React.createElement(ReadyShell), container);
        }
      } catch (err) {
        reportError(err);
      }
    })();
  </script>
</body>
</html>`;
}

export const ReactArtifactCard: React.FC<ReactArtifactCardProps> = ({
  code,
  template = "react",
  title = "动态交互原型",
  description,
  defaultTab = "preview",
  className,
}) => {
  const theme = useThemeStore((s) => s.theme);
  const [tab, setTab] = useState<"preview" | "code">(defaultTab);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const iframeId = useId();
  const mountId = `${iframeId}:${reloadKey}`;

  const compilation = useMemo(() => {
    if (template === "html") {
      return { compiled: null as string | null, inferredComponentName: null as string | null, error: null as string | null };
    }
    try {
      const res = compileReactArtifactSource(code);
      return { compiled: res.compiled, inferredComponentName: res.inferredComponentName, error: null as string | null };
    } catch (err) {
      return {
        compiled: null,
        inferredComponentName: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code, template]);

  useEffect(() => {
    setRuntimeError(null);
    setReady(false);
  }, [code, template, reloadKey]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const payload = event.data as { mountId?: string; type?: string; value?: unknown } | null;
      if (!payload || payload.mountId !== mountId) return;
      if (payload.type === "artifact-react-ready") {
        setReady(true);
      } else if (payload.type === "artifact-error") {
        setRuntimeError(String(payload.value ?? "沙箱运行异常"));
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [mountId]);

  const palette = useMemo(() => readHostThemePalette(theme), [theme]);

  const srcDoc = useMemo(() => {
    if (template === "html") {
      return buildHtmlSandboxSrcDoc(code, palette, mountId);
    }
    if (!compilation.compiled) return null;
    return buildPrecompiledReactSrcDoc(
      compilation.compiled,
      compilation.inferredComponentName,
      palette,
      mountId,
    );
  }, [template, code, compilation, palette, mountId]);

  const handleCopy = () => {
    navigator.clipboard?.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const activeError = compilation.error || runtimeError;

  return (
    <div
      className={cn(
        "my-3 flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm transition-all",
        expanded && "fixed inset-4 z-50 m-0 shadow-2xl",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary">
            <Sparkles className="size-3.5" />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-xs font-semibold text-foreground">{title}</span>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
                {template === "react" ? "tsx · sucrase" : "html"}
              </span>
            </div>
            {description && (
              <p className="truncate text-[11px] text-muted-foreground">{description}</p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1">
          <div className="flex rounded-lg border border-border bg-background p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setTab("preview")}
              className={cn(
                "flex items-center gap-1 rounded-md px-2 py-1 transition-colors",
                tab === "preview"
                  ? "bg-primary font-medium text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Eye className="size-3" />
              预览
            </button>
            <button
              type="button"
              onClick={() => setTab("code")}
              className={cn(
                "flex items-center gap-1 rounded-md px-2 py-1 transition-colors",
                tab === "code"
                  ? "bg-primary font-medium text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Code2 className="size-3" />
              代码
            </button>
          </div>

          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            title="重新加载组件"
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <RotateCcw className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            title="复制源码"
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
          </button>
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            title={expanded ? "还原窗口" : "全屏展开"}
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            {expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </button>
        </div>
      </div>

      {activeError && tab === "preview" && (
        <div
          role="alert"
          className="flex items-start gap-2 border-b border-destructive/30 bg-destructive/10 px-3.5 py-2 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
          <span className="break-words">{activeError}</span>
        </div>
      )}

      <div className={cn("relative bg-background", expanded ? "flex-1" : "h-[380px]")}>
        {tab === "preview" ? (
          srcDoc ? (
            <iframe
              key={`${iframeId}-${reloadKey}-${theme}`}
              title={title}
              sandbox="allow-scripts"
              srcDoc={srcDoc}
              data-artifact-ready={ready ? "1" : "0"}
              className="h-full w-full border-0 bg-background"
            />
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center text-xs text-muted-foreground">
              无法渲染预览，请切换到「代码」查看细节。
            </div>
          )
        ) : (
          <pre className="h-full overflow-auto bg-muted/30 p-4 font-mono text-xs leading-relaxed text-foreground">
            <code>{code}</code>
          </pre>
        )}
      </div>
    </div>
  );
};
