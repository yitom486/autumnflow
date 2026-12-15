import React, { Suspense, lazy, memo, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  useIsMarkdownCodeBlock,
  type CodeHeaderProps,
} from "@assistant-ui/react-markdown";
import { cjk } from "@streamdown/cjk";
import {
  defaultComponents,
  defaultRehypePlugins,
  Streamdown,
  useIsCodeFenceIncomplete,
  type PluginConfig,
} from "streamdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import ReactMarkdown from "react-markdown";
import { Check, Copy, CornerDownLeft, Info, Lightbulb, AlertCircle, AlertTriangle, Loader2, ShieldAlert } from "lucide-react";
import { useMessagePartText, type TextMessagePartComponent } from "@assistant-ui/react";
import {
  hasMath,
  normalizeDisplayMath,
  normalizeLooseEmphasis,
  preprocessMarkdown,
} from "@/lib/markdown-preprocess";
import { extractOpenMermaidTail } from "@/lib/streaming-markdown";
import { useSmoothStreamText } from "@/hooks/useSmoothStreamText";
import { getMathPlugins, loadMathPlugins, subscribeMath } from "@/components/assistant/math-plugins";
import { cn } from "@/lib/utils";
import { AcpImageView, isSafeLinkHref, isSafeMediaSrc } from "@/components/assistant/AcpMedia";
import { Citation } from "@/components/primitives/Citations";
import { getHighlighter, ensureLanguage } from "@/lib/shiki-highlighter";
import { useThemeStore } from "@/stores/useThemeStore";
import { rehypeFileReferences, fileLike, resolveFileReference } from "@/lib/file-references";
import { fsReadRaw } from "@/lib/fs-api";
import { MessageFileLink, useMessageFileContext } from "./MessageFiles";
import { StableTextPart } from "./StableTextPart";

const ReactArtifactCard = lazy(() =>
  import("./ReactArtifactCard").then((m) => ({ default: m.ReactArtifactCard }))
);
const GenUiInlineCard = lazy(() =>
  import("./gen-ui/GenUiCard").then((m) => ({ default: m.GenUiInlineCard }))
);

/** react-markdown / streamdown 共用：节点元数据 + 可继承的子节点。 */
type MarkdownNodeProps = {
  node?: unknown;
  children?: React.ReactNode;
};
/** 多数 GFM 标签只用通用 HTML 属性；具体标签的属性是它的结构超集。 */
type MdProps = React.HTMLAttributes<HTMLElement> & MarkdownNodeProps;
type MdAnchorProps = React.AnchorHTMLAttributes<HTMLAnchorElement> & MarkdownNodeProps;
type MdImageProps = React.ImgHTMLAttributes<HTMLImageElement> & MarkdownNodeProps;

export interface ExtendedCodeHeaderProps extends CodeHeaderProps {
  wrap?: boolean;
  onToggleWrap?: () => void;
}

export function inferCodeLanguage(rawLang: string | undefined, codeStr: string): string {
  const clean = (rawLang || "").split(/\s+/)[0]?.toLowerCase().trim();
  if (clean === "tree") {
    return "yaml";
  }
  if (clean && clean !== "plaintext" && clean !== "text" && clean !== "code") {
    return clean;
  }
  // Directory tree characters (├, └, │, ─) or paths with comments (e.g. apps/desktop/... # comment)
  if (
    /[├└│─]/.test(codeStr) ||
    /(?:^|\n)\s*[\w.-]+[/\\]\s*#/.test(codeStr) ||
    /(?:^|\n)\s*#\s+/.test(codeStr)
  ) {
    return "yaml";
  }
  // Shell scripts / commands ($ bun, npm, git, etc.)
  if (/(?:^|\n)\s*[$>]\s+\w+/.test(codeStr) || /(?:^|\n)\s*(?:npm|pnpm|bun|yarn|git|cargo|docker)\s+/.test(codeStr)) {
    return "bash";
  }
  return "plaintext";
}

export const AcpCodeHeader: React.FC<ExtendedCodeHeaderProps> = memo(({ language, code, wrap, onToggleWrap }) => {
  const [copied, setCopied] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const cleanLang = (language || "").toLowerCase().trim();
  const isPreviewable = cleanLang === "react" || cleanLang === "tsx" || cleanLang === "jsx" || cleanLang === "html";
  const hasDisplayBadge = language && language !== "code" && language !== "plaintext" && language !== "text";

  const copy = () => {
    if (!code || copied) return;
    navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="mt-2">
      <div className="flex items-center justify-between rounded-t-lg border border-b-0 border-border bg-background/80 px-3 py-1 text-[11px] font-mono text-muted-foreground">
        <div className="flex items-center gap-2">
          {hasDisplayBadge ? (
            <span className="font-semibold text-foreground/80">{language}</span>
          ) : null}
          {isPreviewable && (
            <button
              type="button"
              onClick={() => setShowPreview((p) => !p)}
              className={cn(
                "px-1.5 py-0.5 rounded text-[10px] font-sans font-medium transition-colors flex items-center gap-1",
                showPreview
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-foreground hover:bg-primary/20"
              )}
              title={showPreview ? "切回代码视图" : "实时渲染并预览此交互组件"}
            >
              <span>{showPreview ? "查看源码" : "运行预览"}</span>
            </button>
          )}
        </div>
        <div className="flex items-center gap-2">
          {onToggleWrap && (
            <button
              type="button"
              onClick={onToggleWrap}
              className={cn(
                "flex items-center gap-1 px-1.5 py-0.5 rounded transition-colors text-[10px] cursor-pointer",
                wrap
                  ? "bg-accent text-foreground font-medium"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent/50"
              )}
              title={wrap ? "关闭自动换行 (当前换行)" : "开启自动换行 (当前单行截断)"}
            >
              <CornerDownLeft className="w-3 h-3" />
              <span>{wrap ? "已换行" : "换行"}</span>
            </button>
          )}
          <button
            onClick={copy}
            className="flex items-center gap-1 hover:text-foreground transition-colors cursor-pointer"
            title="复制代码"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-success" /> : <Copy className="w-3.5 h-3.5" />}
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>

      {showPreview && isPreviewable && (
        <Suspense
          fallback={
            <div className="p-3 text-xs text-muted-foreground animate-pulse border border-border bg-background/60">
              沙箱加载中…
            </div>
          }
        >
          <ReactArtifactCard
            code={code}
            template={cleanLang === "html" ? "html" : "react"}
            title={`${language} 原型预览`}
            className="rounded-t-none mt-0 border-t-0"
          />
        </Suspense>
      )}
    </div>
  );
});

export const AcpSyntaxHighlighter: React.FC<{
  language?: string;
  code: string;
  wrap?: boolean;
}> = memo(({ language, code, wrap = false }) => {
  const theme = useThemeStore((s) => s.theme);
  const [highlighted, setHighlighted] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const cleanLang = inferCodeLanguage(language, code);

    // 节流防抖：在流式输出期间（高达 180~240 帧/秒），避免重度 Shiki 语法树在每一帧都阻塞主线程，
    // 75ms 节流窗口内由原生的 pre/code 无闪烁同帧渲染，停顿或完成后无缝过渡至完整高亮 HTML。
    const timer = setTimeout(async () => {
      try {
        const hl = await getHighlighter();
        const l = await ensureLanguage(hl, cleanLang);
        const shikiTheme = theme === "light" ? "github-light-high-contrast" : "github-dark-default";
        const out = hl.codeToHtml(code, {
          lang: l,
          theme: shikiTheme,
        });
        if (active) setHighlighted(out);
      } catch {
        if (active) setHighlighted(null);
      }
    }, 75);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [code, language, theme]);

  if (!highlighted) {
    return (
      <pre
        className={cn(
          "overflow-x-auto rounded-b-lg border border-t-0 border-border bg-background/80 px-3 py-2.5 text-xs leading-relaxed font-mono text-foreground select-text",
          wrap && "whitespace-pre-wrap break-words"
        )}
      >
        <code>{code}</code>
      </pre>
    );
  }

  return (
    <div
      data-testid="acp-highlighted-code"
      className={cn(
        "overflow-x-auto rounded-b-lg border border-t-0 border-border bg-background/80 px-3 py-2.5 text-xs leading-relaxed font-mono text-foreground [&_pre]:!bg-transparent [&_pre]:!p-0 [&_pre]:!m-0 [&_pre]:!border-0 [&_code]:!bg-transparent [&_code]:!p-0 select-text",
        wrap && "whitespace-pre-wrap break-words [&_pre]:!whitespace-pre-wrap [&_code]:!whitespace-pre-wrap"
      )}
      dangerouslySetInnerHTML={{ __html: highlighted }}
    />
  );
});

const ALERT_STYLES: Record<string, {
  border: string;
  bg: string;
  text: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
}> = {
  NOTE: {
    border: "border-primary/30",
    bg: "bg-primary/8",
    text: "text-primary",
    icon: Info,
    label: "Note",
  },
  TIP: {
    border: "border-success/35",
    bg: "bg-success/10",
    text: "text-success",
    icon: Lightbulb,
    label: "Tip",
  },
  IMPORTANT: {
    border: "border-signal/35",
    bg: "bg-signal/10",
    text: "text-signal",
    icon: AlertCircle,
    label: "Important",
  },
  WARNING: {
    border: "border-warning/35",
    bg: "bg-warning/10",
    text: "text-warning",
    icon: AlertTriangle,
    label: "Warning",
  },
  CAUTION: {
    border: "border-destructive/35",
    bg: "bg-destructive/10",
    text: "text-destructive",
    icon: ShieldAlert,
    label: "Caution",
  },
};

export const AcpBlockquote: React.FC<React.BlockquoteHTMLAttributes<HTMLQuoteElement> & MarkdownNodeProps> = memo(({ className, children, node: _node, ...props }) => {
  const childArray = React.Children.toArray(children);
  const contentChildren = childArray.filter(
    (c) => typeof c !== "string" || c.trim().length > 0
  );
  const firstChild = contentChildren[0];
  const firstChildProps = React.isValidElement(firstChild)
    ? (firstChild.props as { children?: React.ReactNode })
    : undefined;

  if (firstChildProps?.children) {
    const pChildren = React.Children.toArray(firstChildProps.children);
    const firstText = typeof pChildren[0] === "string" ? pChildren[0] : "";
    const match = firstText.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(\n)?/i);

    if (match) {
      const alertType = match[1].toUpperCase();
      const style = ALERT_STYLES[alertType] || ALERT_STYLES.NOTE;
      const Icon = style.icon;
      const restText = firstText.slice(match[0].length);
      const remainingPChildren = restText ? [restText, ...pChildren.slice(1)] : pChildren.slice(1);
      const newFirstChild = React.cloneElement(firstChild as React.ReactElement<{ children?: React.ReactNode }>, {}, ...remainingPChildren);
      const otherChildren = contentChildren.slice(1);

      return (
        <div
          data-alert={alertType.toLowerCase()}
          className={cn(
            "my-3 rounded-lg border px-3.5 py-2.5 text-xs text-foreground shadow-xs leading-relaxed",
            style.border,
            style.bg,
            className
          )}
        >
          <div className={cn("flex items-center gap-1.5 font-semibold text-[12px] mb-1 select-none", style.text)}>
            <Icon className="w-3.5 h-3.5 shrink-0" />
            <span>{style.label}</span>
          </div>
          <div className="space-y-1.5 [&>p]:my-1">
            {newFirstChild}
            {otherChildren}
          </div>
        </div>
      );
    }
  }

  return (
    <blockquote
      className={cn("my-2 border-l-2 border-primary/50 pl-3 text-muted-foreground italic", className)}
      {...props}
    >
      {children}
    </blockquote>
  );
});

/**
 * 结构级 AST 语义比对器：
 * 严格忽略 position（行、列、字符 offset 偏移量）与 data 等解析元数据，
 * 仅深度比对节点类型、标签名、文本值、业务属性（className/href/src等）以及子节点语义树。
 * 这彻底杜绝了尾部追加新 token 导致前序已渲染块（段落、表格、代码块）因 position 偏移而无谓重渲染的问题。
 */
type HastLikeNode = {
  type?: unknown;
  tagName?: unknown;
  value?: unknown;
  properties?: Record<string, unknown>;
  children?: unknown[];
};

export function areHastNodesSemanticallyEqual(prev: unknown, next: unknown, depth = 0): boolean {
  if (Object.is(prev, next)) return true;
  if (depth > 64) return false;
  if (!prev || !next || typeof prev !== "object" || typeof next !== "object") return false;

  if (Array.isArray(prev)) {
    if (!Array.isArray(next) || prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      if (!areHastNodesSemanticallyEqual(prev[i], next[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(next)) return false;

  const prevNode = prev as HastLikeNode;
  const nextNode = next as HastLikeNode;
  if (prevNode.type !== nextNode.type) return false;
  if (prevNode.tagName !== nextNode.tagName) return false;
  if (prevNode.value !== nextNode.value) return false;

  // 比对 properties（className、href、src、alt、align 等）
  const prevProps = prevNode.properties ?? {};
  const nextProps = nextNode.properties ?? {};
  const prevPropKeys = Object.keys(prevProps);
  const nextPropKeys = Object.keys(nextProps);
  if (prevPropKeys.length !== nextPropKeys.length) return false;
  for (const k of prevPropKeys) {
    if (!areHastNodesSemanticallyEqual(prevProps[k], nextProps[k], depth + 1)) return false;
  }

  // 递归比对子节点语义，完全豁免 position/offset/data
  const prevChildren = prevNode.children ?? [];
  const nextChildren = nextNode.children ?? [];
  if (prevChildren.length !== nextChildren.length) return false;
  for (let i = 0; i < prevChildren.length; i++) {
    if (!areHastNodesSemanticallyEqual(prevChildren[i], nextChildren[i], depth + 1)) return false;
  }

  return true;
}

export function memoizeStableMarkdownComponents<T extends Record<string, React.ElementType>>(components: T): T {
  const entries = Object.entries(components).map(([key, value]) => {
    if (!value) return [key, value] as const;
    const Component = value;
    const WithoutNode = ({ node: _node, ...props }: Record<string, unknown>) => {
      return <Component {...props} />;
    };
    WithoutNode.displayName = `StableMemo(${key})`;
    return [
      key,
      memo(WithoutNode, (prev, next) => {
        return areHastNodesSemanticallyEqual(prev.node, next.node);
      }),
    ] as const;
  });
  return Object.fromEntries(entries) as unknown as T;
}

function scrollToHeadingAnchor(anchorEl: HTMLElement, rawId: string): void {
  let decoded = rawId;
  try {
    decoded = decodeURIComponent(rawId);
  } catch {
    // keep rawId
  }
  const targetId = decoded.trim();
  if (!targetId) return;
  const container = anchorEl.closest(".acp-md") ?? document;
  const withIds = container.querySelectorAll<HTMLElement>("[id]");
  for (const el of withIds) {
    if (el.id === targetId || el.id === rawId) {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
  }
  const slug = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, "-");
  const wantedSlug = slug(targetId);
  const headings = container.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6");
  for (const h of headings) {
    const text = h.textContent || "";
    if (text.trim().toLowerCase() === targetId.toLowerCase() || (wantedSlug && slug(text) === wantedSlug)) {
      h.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
  }
}

const LOCAL_IMAGE_RE = /\.(png|jpe?g|gif|webp|svg|ico|avif|bmp)$/i;

const LocalMarkdownImage: React.FC<{ src?: string; alt?: string }> = memo(({ src, alt }) => {
  const ctx = useMessageFileContext();
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const safeExternal = isSafeMediaSrc(src);
  const localTarget = useMemo(() => {
    if (safeExternal || typeof src !== "string" || !ctx.cwd) return null;
    const resolved = resolveFileReference(src, {
      cwd: ctx.cwd,
      currentFilePath: ctx.currentFilePath,
      extraRoots: ctx.extraRoots,
    });
    if (!resolved || !LOCAL_IMAGE_RE.test(resolved.path)) return null;
    return resolved;
  }, [safeExternal, src, ctx.cwd, ctx.currentFilePath, ctx.extraRoots]);

  useEffect(() => {
    if (!localTarget) {
      setBlobUrl(null);
      setFailed(false);
      return;
    }
    let cancelled = false;
    let created: string | null = null;
    setFailed(false);
    void fsReadRaw(localTarget.cwd, localTarget.path)
      .then((res) => {
        if (cancelled) return;
        if (typeof URL.createObjectURL !== "function") {
          setFailed(true);
          return;
        }
        created = URL.createObjectURL(res.blob);
        setBlobUrl(created);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (created && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(created);
      }
    };
  }, [localTarget]);

  if (safeExternal && src) {
    return <AcpImageView src={src} alt={alt} />;
  }
  if (localTarget && blobUrl && !failed) {
    return <AcpImageView src={blobUrl} alt={alt} />;
  }
  return (
    <span className="text-muted-foreground text-xs">
      {alt || "（已拦截不安全图片地址）"}
    </span>
  );
});

function MarkdownSpan({ node: _node, children, "data-af-file": value, ...props }: MdProps & { "data-af-file"?: string }) {
  if (typeof value === "string" && value) return <MessageFileLink value={value}>{children}</MessageFileLink>;
  return <span {...props}>{children}</span>;
}

function MarkdownLink({ node: _node, className, href, children, ...props }: MdAnchorProps) {
  if (typeof href === "string" && href.startsWith("#")) {
    return (
      <a
        {...props}
        href={href}
        onClick={(e) => {
          e.preventDefault();
          scrollToHeadingAnchor(e.currentTarget, href.slice(1));
        }}
        className={cn("text-primary underline underline-offset-2 cursor-pointer", className)}
      >
        {children}
      </a>
    );
  }
  if (typeof href === "string" && fileLike(href, true)) {
    return <MessageFileLink value={href}>{children}</MessageFileLink>;
  }
  if (!isSafeLinkHref(href)) return <span className="text-muted-foreground">{children}</span>;
  const citation = extractNodeText(children).trim().match(/^\[?(\d+)\]?$/);
  if (citation && /^https?:\/\//i.test(href)) {
    // Link to the actual source even if the per-message list is collapsed,
    // deduplicated, or does not use the model's numbering.
    const index = Number(citation[1]);
    return <Citation citationId={"ref-" + index} index={index} idPrefix="source" url={href} className={className} />;
  }
  return (
    <a {...props} href={href} className={cn("text-primary underline underline-offset-2", className)}
      target="_blank" rel="noopener noreferrer">{children}</a>
  );
}

/** 结构语义 Memoized 组件映射，完整覆盖所有 GFM 标签并为表格赋予高稳定性布局 */
const acpComponents = memoizeStableMarkdownComponents({
  h1: ({ className, ...props }: MdProps) => (
    <h1 className={cn("text-base font-bold text-foreground mt-3 mb-1.5", className)} {...props} />
  ),
  h2: ({ className, ...props }: MdProps) => (
    <h2 className={cn("text-[15px] font-bold text-foreground mt-3 mb-1.5", className)} {...props} />
  ),
  h3: ({ className, ...props }: MdProps) => (
    <h3 className={cn("text-sm font-bold text-foreground mt-2.5 mb-1", className)} {...props} />
  ),
  h4: ({ className, ...props }: MdProps) => (
    <h4 className={cn("text-[13px] font-bold text-foreground mt-2 mb-1", className)} {...props} />
  ),
  h5: ({ className, ...props }: MdProps) => (
    <h5 className={cn("text-[12px] font-bold text-foreground mt-2 mb-1", className)} {...props} />
  ),
  h6: ({ className, ...props }: MdProps) => (
    <h6 className={cn("text-[11px] font-bold text-foreground mt-1.5 mb-1 text-muted-foreground", className)} {...props} />
  ),
  p: ({ className, ...props }: MdProps) => (
    <p className={cn("my-1.5 leading-relaxed", className)} {...props} />
  ),
  ul: ({ className, ...props }: MdProps) => (
    <ul className={cn("my-1.5 ml-4 list-disc space-y-1 marker:text-muted-foreground", className)} {...props} />
  ),
  ol: ({ className, ...props }: MdProps) => (
    <ol className={cn("my-1.5 ml-4 list-decimal space-y-1 marker:text-muted-foreground", className)} {...props} />
  ),
  li: ({ className, ...props }: MdProps) => (
    <li className={cn("leading-relaxed", className)} {...props} />
  ),
  blockquote: AcpBlockquote,
  a: MarkdownLink,
  strong: ({ className, ...props }: MdProps) => (
    <strong className={cn("font-semibold", className)} {...props} />
  ),
  b: ({ className, ...props }: MdProps) => (
    <b className={cn("font-semibold", className)} {...props} />
  ),
  em: ({ className, ...props }: MdProps) => (
    <em className={cn("italic", className)} {...props} />
  ),
  i: ({ className, ...props }: MdProps) => (
    <i className={cn("italic", className)} {...props} />
  ),
  hr: ({ className, ...props }: MdProps) => <hr className={cn("my-3 border-border", className)} {...props} />,
  table: ({ className, ...props }: MdProps) => (
    <div className="my-2 overflow-x-auto rounded-lg border border-border bg-card/40 transition-[height] duration-75">
      <table className={cn("w-full text-xs border-collapse table-auto sm:table-fixed [contain:inline-size]", className)} {...props} />
    </div>
  ),
  thead: ({ className, ...props }: MdProps) => (
    <thead className={cn("bg-muted/70 sticky top-0 z-1", className)} {...props} />
  ),
  tbody: ({ className, ...props }: MdProps) => (
    <tbody className={cn("divide-y divide-border/40", className)} {...props} />
  ),
  tr: ({ className, ...props }: MdProps) => (
    <tr className={cn("transition-colors hover:bg-muted/30", className)} {...props} />
  ),
  th: ({ className, ...props }: MdProps) => (
    <th className={cn("px-3 py-2 text-left font-semibold text-foreground border-b border-border break-words [overflow-wrap:anywhere] min-w-[70px]", className)} {...props} />
  ),
  td: ({ className, ...props }: MdProps) => (
    <td className={cn("px-3 py-2 border-b border-border/60 align-top break-words [overflow-wrap:anywhere] min-w-[70px] tabular-nums", className)} {...props} />
  ),
  pre: ({ className, ...props }: MdProps) => (
    <pre className={cn("overflow-x-auto rounded-b-lg border border-t-0 border-border bg-background/80 px-3 py-2.5 text-xs leading-relaxed font-mono text-foreground", className)} {...props} />
  ),
  code: function AcpCode({ className, ...props }: MdProps) {
    const isBlock = useIsMarkdownCodeBlock();
    if (!isBlock) {
      return (
        <code className={cn("rounded bg-muted px-1 py-0.5 font-mono text-[12px] text-foreground", className)} {...props} />
      );
    }
    return <code className={className} {...props} />;
  },
  img: function AcpImg({ src, alt }: MdImageProps) {
    return <LocalMarkdownImage src={typeof src === "string" ? src : undefined} alt={typeof alt === "string" ? alt : undefined} />;
  },
  kbd: ({ className, ...props }: MdProps) => (
    <kbd
      className={cn(
        "inline-flex items-center justify-center font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded border border-border bg-muted/80 text-foreground shadow-xs select-all mx-0.5 align-middle tracking-tight",
        className
      )}
      {...props}
    />
  ),
  mark: ({ className, ...props }: MdProps) => (
    <mark className={cn("bg-primary/20 text-foreground px-1 py-0.5 rounded font-medium", className)} {...props} />
  ),
  del: ({ className, ...props }: MdProps) => (
    <del className={cn("line-through opacity-70", className)} {...props} />
  ),
  s: ({ className, ...props }: MdProps) => (
    <s className={cn("line-through opacity-70", className)} {...props} />
  ),
  ins: ({ className, ...props }: MdProps) => (
    <ins className={cn("underline underline-offset-2 decoration-primary", className)} {...props} />
  ),
  u: ({ className, ...props }: MdProps) => (
    <u className={cn("underline underline-offset-2", className)} {...props} />
  ),
  sub: ({ className, ...props }: MdProps) => (
    <sub className={cn("text-[10px] align-sub", className)} {...props} />
  ),
  sup: ({ className, ...props }: MdProps) => (
    <sup className={cn("text-[10px] align-super", className)} {...props} />
  ),
  abbr: ({ className, ...props }: MdProps) => (
    <abbr
      className={cn("underline decoration-dotted underline-offset-4 cursor-help", className)}
      {...props}
    />
  ),
  details: ({ className, ...props }: MdProps) => (
    <details
      className={cn(
        "my-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs transition-colors open:bg-muted/50",
        className
      )}
      {...props}
    />
  ),
  summary: ({ className, ...props }: MdProps) => (
    <summary
      className={cn(
        "font-medium text-foreground cursor-pointer select-none outline-none py-0.5 hover:text-primary transition-colors flex items-center gap-1.5",
        className
      )}
      {...props}
    />
  ),
  span: MarkdownSpan,
  div: ({ className, ...props }: MdProps) => <div className={className} {...props} />,
  section: ({ className, ...props }: MdProps) => <section className={className} {...props} />,
  CodeHeader: AcpCodeHeader,
  SyntaxHighlighter: AcpSyntaxHighlighter,
});

/**
 * 流式 Markdown 文本部件（MessagePrimitive.Parts 的 Text 槽）。
 * - 文本取自 part 上下文，无需传参
 * - defer: 解析降优先级，token 流不阻塞输入/滚动
 * - smooth(默认开): 打字机揭示动效，prefers-reduced-motion 自动关
 * - componentsByLanguage.mermaid: 图表走懒加载渲染器（与引擎无关，
 *   streamdown 同理也要另装插件；此处直接注册即可）
 */
const AcpMermaidDiagram = lazy(() => import("./AcpMermaidDiagram"));

interface StreamingMarkdownContextValue {
  readonly isStreaming: boolean;
  readonly openMermaidTail: string | null;
}

const StreamingMarkdownContext = React.createContext<StreamingMarkdownContextValue>({
  isStreaming: false,
  openMermaidTail: null,
});

const MermaidStreamingPlaceholder: React.FC = () => (
  <div
    data-mermaid-streaming
    role="status"
    className="my-2 flex items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground"
  >
    <Loader2 className="w-3.5 h-3.5 animate-spin motion-reduce:animate-none text-primary shrink-0" />
    <span>Mermaid 图表流式生成中，闭合后自动渲染交互视图…</span>
  </div>
);

const MermaidBlock: React.FC<{ code: string }> = ({ code }) => {
  const { isStreaming, openMermaidTail } = useContext(StreamingMarkdownContext);
  if (isStreaming && openMermaidTail !== null && code.trim() === openMermaidTail) {
    return <MermaidStreamingPlaceholder />;
  }
  return (
    <div data-mermaid-block>
      <Suspense
        fallback={
          <div
            className="my-2 flex items-center gap-2 rounded-lg border border-border bg-background/60 px-3 py-4 text-xs text-muted-foreground"
            role="status"
          >
            <span className="w-2 h-2 rounded-full bg-primary animate-pulse shrink-0" />
            <span className="animate-pulse">图表组件加载中…</span>
          </div>
        }
      >
        <AcpMermaidDiagram code={code} />
      </Suspense>
    </div>
  );
};

const ReactPreviewBlock: React.FC<{ code: string }> = ({ code }) => (
  <Suspense
    fallback={
      <div className="my-2 p-3 text-xs text-muted-foreground animate-pulse border border-border rounded-lg bg-background/60">
        正在挂载沙箱组件…
      </div>
    }
  >
    <ReactArtifactCard code={code} template="react" />
  </Suspense>
);

const HtmlPreviewBlock: React.FC<{ code: string }> = ({ code }) => (
  <Suspense
    fallback={
      <div className="my-2 p-3 text-xs text-muted-foreground animate-pulse border border-border rounded-lg bg-background/60">
        正在挂载 HTML 沙箱…
      </div>
    }
  >
    <ReactArtifactCard code={code} template="html" />
  </Suspense>
);

const GenUiMarkdownBlock: React.FC<{ code: string; streaming?: boolean }> = ({
  code,
  streaming = false,
}) => (
  <Suspense
    fallback={
      <div
        role="status"
        className="my-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground animate-pulse"
      >
        正在加载声明式交互视图…
      </div>
    }
  >
    <GenUiInlineCard raw={code} streaming={streaming} />
  </Suspense>
);

const BASE_REMARK = [remarkGfm];
const BASE_REHYPE = [rehypeRaw];

type StreamdownPluginKey = "code" | "math";

// Keep `@streamdown/cjk` eager (1.8 KB) so streaming Chinese text never triggers mid-stream remounts.
const cachedStreamdownPlugins: PluginConfig = { cjk };
const inflightStreamdownLoads: Partial<Record<StreamdownPluginKey, Promise<void>>> = {};

async function loadStreamdownPlugin(key: StreamdownPluginKey): Promise<void> {
  if (cachedStreamdownPlugins[key]) return;
  if (!inflightStreamdownLoads[key]) {
    inflightStreamdownLoads[key] = (async () => {
      if (key === "code") {
        const mod = await import("@streamdown/code");
        cachedStreamdownPlugins.code = mod.code;
      } else if (key === "math") {
        const [mod] = await Promise.all([
          import("@streamdown/math"),
          import("katex/dist/katex.min.css"),
        ]);
        cachedStreamdownPlugins.math = mod.createMathPlugin({ singleDollarTextMath: true });
      }
    })();
  }
  await inflightStreamdownLoads[key];
}

const [defaultHardenFn, defaultHardenOpts] = Array.isArray(defaultRehypePlugins.harden)
  ? (defaultRehypePlugins.harden as [unknown, Record<string, unknown>])
  : [defaultRehypePlugins.harden, {}];

const customSanitizePlugin = (() => {
  const rawSanitize = defaultRehypePlugins.sanitize;
  if (Array.isArray(rawSanitize) && rawSanitize.length >= 2 && rawSanitize[1] && typeof rawSanitize[1] === "object") {
    const schema = rawSanitize[1] as { tagNames?: string[]; attributes?: Record<string, unknown[]> };
    const nextTags = Array.isArray(schema.tagNames)
      ? Array.from(new Set([...schema.tagNames, "mark", "abbr"]))
      : undefined;
    const attributes = { ...schema.attributes, span: [...(schema.attributes?.span ?? []), "dataAfFile"] };
    return [rawSanitize[0], { ...schema, attributes, ...(nextTags ? { tagNames: nextTags } : {}) }];
  }
  return rawSanitize;
})();

const STREAMDOWN_REHYPE_PLUGINS = [
  defaultRehypePlugins.raw,
  rehypeFileReferences,
  customSanitizePlugin,
  ...(defaultRehypePlugins.undoubleClobberPrefix
    ? [defaultRehypePlugins.undoubleClobberPrefix]
    : []),
  [defaultHardenFn, { ...defaultHardenOpts, linkBlockPolicy: "text-only" }],
] as NonNullable<React.ComponentProps<typeof Streamdown>["rehypePlugins"]>;

const STREAMDOWN_CONTROLS = {
  code: true,
  table: true,
} as const;

const STREAMDOWN_SHIKI_THEME: NonNullable<React.ComponentProps<typeof Streamdown>["shikiTheme"]> = [
  "github-light",
  "github-dark",
];

function extractNodeText(children: React.ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(extractNodeText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(children)) {
    return extractNodeText(children.props.children);
  }
  return "";
}

/** Normalize LaTeX `\[...\]` / `\(...\)` & loose CJK emphasis without closing open fences (Streamdown handles incomplete fences natively). */
function normalizeForStreamdown(md: string): string {
  if (!md) return md;
  let out = md;
  if (out.includes("\\[") || out.includes("\\(")) {
    out = out.replace(
      /(```[\s\S]*?```|`[^`\n]*`)|(\\\[([\s\S]*?)\\\])|(\\\(([^\n]+?)\\\))/g,
      (full, code, _block, blockInner, _inline, inlineInner) => {
        if (code) return code;
        if (typeof blockInner === "string") return `\n\n$$\n${blockInner.trim()}\n$$\n\n`;
        if (typeof inlineInner === "string") return `$${inlineInner}$`;
        return full;
      },
    );
  }
  if (out.includes("$$")) {
    out = normalizeDisplayMath(out);
  }
  if (out.includes("*") || out.includes("_")) {
    out = normalizeLooseEmphasis(out);
  }
  return out;
}

const PreviewableStreamdownCode: React.FC<{
  lang: string;
  code: string;
  codeProps: React.ComponentProps<typeof defaultComponents.code>;
}> = memo(({ lang, code, codeProps }) => {
  const [showPreview, setShowPreview] = useState(false);
  return (
    <div className="my-2 space-y-1.5">
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => setShowPreview((prev) => !prev)}
          className={cn(
            "px-2 py-0.5 rounded-md text-[11px] font-sans font-medium transition-colors border border-border cursor-pointer",
            showPreview
              ? "bg-primary text-primary-foreground border-primary"
              : "bg-muted/60 text-foreground hover:bg-accent",
          )}
          title={showPreview ? "隐藏实时预览" : "实时渲染并预览此交互组件"}
        >
          {showPreview ? "隐藏预览" : "运行预览"}
        </button>
      </div>
      {showPreview && (
        <Suspense
          fallback={
            <div className="p-3 text-xs text-muted-foreground animate-pulse border border-border rounded-lg bg-background/60">
              沙箱加载中…
            </div>
          }
        >
          <ReactArtifactCard
            code={code}
            template={lang === "html" ? "html" : "react"}
            title={`${lang} 原型预览`}
          />
        </Suspense>
      )}
      <defaultComponents.code {...codeProps} />
    </div>
  );
});

const streamdownComponents: NonNullable<React.ComponentProps<typeof Streamdown>["components"]> = {
  blockquote: AcpBlockquote,
  a: MarkdownLink,
  span: MarkdownSpan,
  img: function StreamdownAcpImg({ src, alt }: MdImageProps) {
    return <LocalMarkdownImage src={typeof src === "string" ? src : undefined} alt={typeof alt === "string" ? alt : undefined} />;
  },
  code: function StreamdownAcpCode(props: React.ComponentProps<typeof defaultComponents.code>) {
    const incomplete = useIsCodeFenceIncomplete();
    const { isStreaming, openMermaidTail } = useContext(StreamingMarkdownContext);
    const isBlock = (props as Record<string, unknown>)["data-block"] === "true";
    const className = typeof props.className === "string" ? props.className : "";
    const langMatch = /language-([-\w]+)/.exec(className);
    const lang = langMatch?.[1]?.toLowerCase() ?? "";

    if (isBlock && lang) {
      const rawCode = extractNodeText(props.children).replace(/\n$/, "");
      if (lang === "mermaid") {
        if (incomplete || (isStreaming && openMermaidTail !== null && rawCode.trim() === openMermaidTail)) {
          return <MermaidStreamingPlaceholder />;
        }
        return <MermaidBlock code={rawCode} />;
      }
      if (lang === "gen-ui" || lang === "genui") {
        return <GenUiMarkdownBlock code={rawCode} streaming={incomplete || isStreaming} />;
      }
      if (
        lang === "react-preview" ||
        lang === "tsx-preview" ||
        lang === "jsx-preview" ||
        lang === "ui-preview"
      ) {
        if (!incomplete) return <ReactPreviewBlock code={rawCode} />;
      }
      if (lang === "html-preview") {
        if (!incomplete) return <HtmlPreviewBlock code={rawCode} />;
      }
      if (
        (lang === "react" || lang === "tsx" || lang === "jsx" || lang === "html") &&
        !incomplete &&
        rawCode.trim().length > 0
      ) {
        return <PreviewableStreamdownCode lang={lang} code={rawCode} codeProps={props} />;
      }
    }
    return <defaultComponents.code {...props} />;
  },
  kbd: ({ className, ...props }: MdProps) => (
    <kbd
      className={cn(
        "inline-flex items-center justify-center font-mono text-[11px] font-semibold px-1.5 py-0.5 rounded border border-border bg-muted/80 text-foreground shadow-xs select-all mx-0.5 align-middle tracking-tight",
        className,
      )}
      {...props}
    />
  ),
  mark: ({ className, ...props }: MdProps) => (
    <mark className={cn("bg-primary/20 text-foreground px-1 py-0.5 rounded font-medium", className)} {...props} />
  ),
  details: ({ className, ...props }: MdProps) => (
    <details
      className={cn(
        "my-2 rounded-lg border border-border bg-muted/30 p-2.5 text-xs transition-colors open:bg-muted/50",
        className,
      )}
      {...props}
    />
  ),
  summary: ({ className, ...props }: MdProps) => (
    <summary
      className={cn(
        "font-medium text-foreground cursor-pointer select-none outline-none py-0.5 hover:text-primary transition-colors flex items-center gap-1.5",
        className,
      )}
      {...props}
    />
  ),
};

const AcpMarkdownContent = memo(() => {
  const part = useMessagePartText();
  const isRunning = part.status.type === "running";
  /**
   * 单一权威流式渲染管线：
   * - `useSmoothStreamText` 是唯一揭示引擎：挂载时直接以全量存量起步（零重播），
   *   仅对后续新增增量做 τ=60ms 刷新率无关动态帧率平滑推进（原生 rAF，无固定 16/32ms 上限）；
   * - `Streamdown` 负责块级冻结缓存（前序闭合块零重解析）+ 原生 `parseIncompleteMarkdown`
   *   + `@streamdown/cjk` 中文标点零抖动；关闭其内置词级 `animated`（`opacity: 0` 延迟队列），
   *   杜绝重切会话时的整段隐形重播，并保证尾部光标与最后一个可见字符严格同帧贴合；
   * - 代码高亮（`@streamdown/code`）与公式（`@streamdown/math`）按需懒加载，不阻塞首屏。
   */
  const smoothText = useSmoothStreamText(part.text, isRunning);
  const normalized = useMemo(() => normalizeForStreamdown(smoothText), [smoothText]);
  const [, setPluginTick] = useState(0);

  const needsCode = normalized.includes("```") || normalized.includes("~~~");
  const needsMath = useMemo(() => hasMath(normalized), [normalized]);

  useEffect(() => {
    let cancelled = false;
    const needed: StreamdownPluginKey[] = [];
    if (needsCode && !cachedStreamdownPlugins.code) needed.push("code");
    if (needsMath && !cachedStreamdownPlugins.math) needed.push("math");
    if (needed.length === 0) return;
    void Promise.all(needed.map((k) => loadStreamdownPlugin(k))).then(() => {
      if (!cancelled) setPluginTick((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [needsCode, needsMath]);

  const activePlugins = useMemo<PluginConfig>(() => {
    const out: PluginConfig = { cjk: cachedStreamdownPlugins.cjk };
    if (cachedStreamdownPlugins.code) out.code = cachedStreamdownPlugins.code;
    if (cachedStreamdownPlugins.math) out.math = cachedStreamdownPlugins.math;
    return out;
  }, [Boolean(cachedStreamdownPlugins.code), Boolean(cachedStreamdownPlugins.math)]);

  const openMermaidTail = useMemo(
    () => (isRunning ? extractOpenMermaidTail(smoothText) : null),
    [isRunning, smoothText],
  );
  const streamCtx = useMemo<StreamingMarkdownContextValue>(
    () => ({ isStreaming: isRunning, openMermaidTail }),
    [isRunning, openMermaidTail],
  );

  const everStreamedRef = useRef(isRunning);
  if (isRunning) {
    everStreamedRef.current = true;
  }

  return (
    <StreamingMarkdownContext.Provider value={streamCtx}>
      <div className="acp-md af-streamdown acp-preview-body min-w-0 max-w-full text-sm leading-relaxed break-words text-foreground">
        <Streamdown
          mode={isRunning || everStreamedRef.current ? "streaming" : "static"}
          isAnimating={isRunning}
          animated={false}
          components={streamdownComponents}
          caret={undefined}
          parseIncompleteMarkdown={isRunning}
          plugins={activePlugins}
          rehypePlugins={STREAMDOWN_REHYPE_PLUGINS}
          controls={STREAMDOWN_CONTROLS}
          shikiTheme={STREAMDOWN_SHIKI_THEME}
          className="text-sm leading-relaxed"
        >
          {normalized}
        </Streamdown>
      </div>
    </StreamingMarkdownContext.Provider>
  );
});

export const AcpMarkdownText: TextMessagePartComponent = memo(() => (
  <StableTextPart>
    <AcpMarkdownContent />
  </StableTextPart>
));

export interface AcpStandaloneMarkdownProps {
  content: string;
  className?: string;
}

const InPreContext = React.createContext(false);

const StandaloneCodeBlock: React.FC<{ language?: string; codeString: string }> = memo(({ language, codeString }) => {
  const isTree = useMemo(
    () => /([├└│─]|(?:^|\n)\s*[\w.-]+[/\\](\s*#|\s*$))/m.test(codeString),
    [codeString]
  );
  const [wrap, setWrap] = useState(isTree);
  const inferredLang = useMemo(() => inferCodeLanguage(language, codeString), [language, codeString]);
  const displayLang = language || (isTree ? "tree" : "");

  return (
    <div className="my-1.5 select-text">
      <AcpCodeHeader
        language={displayLang}
        code={codeString}
        wrap={wrap}
        onToggleWrap={() => setWrap((w) => !w)}
      />
      <AcpSyntaxHighlighter language={inferredLang} code={codeString} wrap={wrap} />
    </div>
  );
});

const standaloneMarkdownComponents: NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]> = {
  ...(acpComponents as unknown as NonNullable<React.ComponentProps<typeof ReactMarkdown>["components"]>),
  pre: function StandalonePre({ children }: React.ComponentPropsWithoutRef<"pre">) {
    return (
      <InPreContext.Provider value={true}>
        {children}
      </InPreContext.Provider>
    );
  },
  code: function StandaloneCode({ className: codeClassName, children, ...props }: React.ComponentPropsWithoutRef<"code">) {
    const inPre = React.useContext(InPreContext);
    const match = /language-([-\w]+)/.exec(codeClassName || "");
    const codeString = String(children || "").replace(/\n$/, "");
    if (inPre || match) {
      const lang = match ? match[1] : "";
      if (lang.toLowerCase() === "mermaid") {
        return <MermaidBlock code={codeString} />;
      }
      if (lang.toLowerCase() === "gen-ui" || lang.toLowerCase() === "genui") {
        return <GenUiMarkdownBlock code={codeString} streaming={false} />;
      }
      return (
        <StandaloneCodeBlock language={lang} codeString={codeString} />
      );
    }
    return (
      <code className={cn("rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground", codeClassName)} {...props}>
        {children}
      </code>
    );
  },
};

/**
 * 独立 Markdown 渲染器（用于工作台 Markdown 文件高亮预览、阶段推进记录折叠区、独立弹窗等无需 assistant-ui PartContext 的场景）。
 * 完整支持 GFM 表格、Shiki 高亮代码块、Mermaid 流程图、GitHub Alert 呼出框及安全 HTML 标签。
 */
export const AcpStandaloneMarkdown: React.FC<AcpStandaloneMarkdownProps> = memo(({ content, className }) => {
  const math = useSyncExternalStore(subscribeMath, getMathPlugins, getMathPlugins);
  const needsMath = useMemo(() => hasMath(content), [content]);
  useEffect(() => {
    if (needsMath && !math) void loadMathPlugins();
  }, [needsMath, math]);
  const useMath = needsMath && !!math;
  const remarkPlugins = useMemo(() => (useMath ? [...BASE_REMARK, ...math!.remark] : BASE_REMARK), [useMath, math]);
  const fileCtx = useMessageFileContext();
  const rehypePlugins = useMemo(() => [
    ...BASE_REHYPE,
    ...(fileCtx.cwd ? [rehypeFileReferences] : []),
    ...(useMath ? math!.rehype : []),
  ], [fileCtx.cwd, useMath, math]);
  const processed = useMemo(() => (useMath ? preprocessMarkdown(math!.preprocess(content)) : preprocessMarkdown(content)), [useMath, math, content]);

  return (
    <div className={cn("acp-md text-xs leading-relaxed break-words text-foreground", className)}>
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={standaloneMarkdownComponents}
      >
        {processed}
      </ReactMarkdown>
    </div>
  );
});

