/**
 * Native built-in Browser Automation MCP tool registrations (low-token AXTree + CDP via Desktop Bridge).
 */
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import type {
  BrowserActionResult,
  BrowserCommand,
  BrowserConsoleResult,
  BrowserNetworkBodyResult,
  BrowserScreenshotResult,
  BrowserSnapshotResult,
} from "../../shared/browser-types";
import { dispatchBrowserCommand } from "../browser/relay";
import { errorMessage } from "./errors";
import { getStudioToolDescriptor } from "./studio-tools";
import { STUDIO_READONLY_ANNOTATIONS, type RegisterStudioToolFn } from "./mcp-ui-types";
import { terminalConversation, terminalWorkspaceCwd } from "./terminal-access";

const BROWSER_INTERACTIVE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

const descFor = (name: string): string => getStudioToolDescriptor(name)!.description;

async function runBrowserTool(
  command: BrowserCommand,
  format: (result: Awaited<ReturnType<typeof dispatchBrowserCommand>>) => CallToolResult,
): Promise<CallToolResult> {
  try {
    const conversationId = command.conversationId ?? terminalConversation() ?? null;
    const cwd = command.cwd ?? terminalWorkspaceCwd() ?? null;
    const scopedCommand: BrowserCommand = {
      ...command,
      conversationId,
      cwd,
    };
    const result = await dispatchBrowserCommand(scopedCommand);
    return format(result);
  } catch (err) {
    return {
      content: [{ type: "text", text: `内置浏览器执行失败：${errorMessage(err)}` }],
      isError: true,
    };
  }
}

export function registerBrowserTools(registerStudioTool: RegisterStudioToolFn): void {
  registerStudioTool(
    "browser_open",
    {
      title: "打开内置浏览器",
      description: descFor("browser_open"),
      inputSchema: {
        url: z.string().min(1).describe("要打开的 http:// 或 https:// 网址（支持 localhost）"),
        tabId: z.string().optional().describe("可选目标标签页 ID，默认复用当前激活标签"),
        newTab: z.boolean().optional().describe("是否在新标签页打开"),
        viewport: z.enum(["desktop", "tablet", "mobile"]).optional().describe("可选视口预设"),
        deviceEmulation: z
          .boolean()
          .optional()
          .describe("是否开启移动设备模拟（Touch 事件 + 移动 UA + 标准设备屏高）"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ url, tabId, newTab, viewport, deviceEmulation }) =>
      runBrowserTool({ action: "open", url, tabId, newTab, viewport, deviceEmulation }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [
            {
              type: "text",
              text: `已打开 [${res.tabId}] ${res.title || res.url} (${res.url})。建议下一步调用 browser_snapshot 获取低成本页面结构与元素 ref。`,
            },
          ],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_viewport",
    {
      title: "无刷新切换浏览器视口",
      description: descFor("browser_viewport"),
      inputSchema: {
        preset: z
          .enum(["desktop", "tablet", "mobile"])
          .optional()
          .describe("视口预设：desktop（跟随面板）/ tablet (768px) / mobile (390px)"),
        width: z.number().int().min(320).max(1920).optional().describe("可选自定义视口宽度像素（320–1920）"),
        height: z.number().int().min(320).max(1600).optional().describe("可选自定义视口高度像素（320–1600）"),
        deviceEmulation: z
          .boolean()
          .optional()
          .describe("是否开启移动设备模拟（Touch 事件 + 移动 UA + 标准机屏高 390×844 / 768×1024）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ preset, width, height, deviceEmulation, tabId }) =>
      runBrowserTool({ action: "viewport", preset, width, height, deviceEmulation, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [
            {
              type: "text",
              text: `${res.detail || "已切换视口"} · 当前页面: ${res.title} (${res.url})`,
            },
          ],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_snapshot",
    {
      title: "页面低成本快照",
      description: descFor("browser_snapshot"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID，默认当前激活标签"),
        interactiveOnly: z.boolean().optional().describe("是否仅输出可交互控件（更省 Token）"),
        maxNodes: z.number().int().min(20).max(600).optional().describe("最大输出节点数（默认 240）"),
        frame: z
          .string()
          .optional()
          .describe("可选目标子 iframe（传编号如 \"1\"、name、URL 片段或 frameId）"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, interactiveOnly, maxNodes, frame }) =>
      runBrowserTool({ action: "snapshot", tabId, interactiveOnly, maxNodes, frame }, (raw) => {
        const res = raw as BrowserSnapshotResult;
        const lines: string[] = [
          `# Browser Snapshot [${res.tabId}]`,
          `Title: ${res.title}`,
          `URL: ${res.url}`,
        ];
        if (res.activeFrame) {
          lines.push(
            `Active Frame: [${res.activeFrame.index}] ${res.activeFrame.name || "(unnamed)"} (${res.activeFrame.url})`,
          );
        }
        lines.push(
          `Refs: ${res.refCount}${res.truncated ? " (truncated)" : ""} | Console errors: ${res.consoleErrors} | Network errors: ${res.networkErrors}`,
        );
        if (res.frames && res.frames.length > 0) {
          lines.push(
            `Frames (${res.frames.length}): ${res.frames
              .slice(0, 8)
              .map((f) => `[${f.index}] ${f.name || "(unnamed)"} (${f.url})`)
              .join(" | ")}`,
          );
        }
        lines.push("", res.snapshot);
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_click",
    {
      title: "点击网页元素",
      description: descFor("browser_click"),
      inputSchema: {
        ref: z.string().optional().describe("来自 browser_snapshot 的元素短引用（如 e4，优先使用）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        frame: z.string().optional().describe("可选目标子 iframe（编号/名称/URL 片段）"),
        doubleClick: z.boolean().optional().describe("是否双击"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ ref, selector, frame, doubleClick, tabId }) =>
      runBrowserTool({ action: "click", ref, selector, frame, doubleClick, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已点击"} · 当前页面: ${res.title} (${res.url})` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_hover",
    {
      title: "悬停网页元素",
      description: descFor("browser_hover"),
      inputSchema: {
        ref: z.string().optional().describe("来自 browser_snapshot 的元素短引用（如 e4，优先使用）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        frame: z.string().optional().describe("可选目标子 iframe（编号/名称/URL 片段）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ ref, selector, frame, tabId }) =>
      runBrowserTool({ action: "hover", ref, selector, frame, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已悬停"} · 当前页面: ${res.title} (${res.url})` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_wait_for",
    {
      title: "等待页面条件",
      description: descFor("browser_wait_for"),
      inputSchema: {
        text: z.string().optional().describe("要等待出现或消失的页面文本"),
        selector: z.string().optional().describe("要等待出现或消失的 CSS 选择器"),
        urlIncludes: z.string().optional().describe("要等待当前 URL 包含（或不再包含）的子串"),
        networkIdle: z.boolean().optional().describe("是否等待 Fetch/XHR/Document 请求全部静默"),
        idleMs: z.number().int().min(200).max(3000).optional().describe("networkIdle 所需的静默毫秒数（默认 500）"),
        state: z.enum(["visible", "hidden"]).optional().describe("目标状态：visible（默认）或 hidden"),
        timeoutMs: z.number().int().min(200).max(15000).optional().describe("最长等待毫秒数（默认 5000，上限 15000）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ text, selector, urlIncludes, networkIdle, idleMs, state, timeoutMs, tabId }) =>
      runBrowserTool(
        { action: "wait_for", text, selector, urlIncludes, networkIdle, idleMs, state, timeoutMs, tabId },
        (raw) => {
          const res = raw as BrowserActionResult;
          return {
            content: [{ type: "text", text: `${res.detail || "等待条件已满足"} · 当前页面: ${res.title} (${res.url})` }],
            structuredContent: { ...res },
          };
        },
      ),
  );

  registerStudioTool(
    "browser_type",
    {
      title: "输入网页文本",
      description: descFor("browser_type"),
      inputSchema: {
        text: z.string().describe("要输入的文本内容"),
        ref: z.string().optional().describe("目标输入框 ref（来自 browser_snapshot）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        frame: z.string().optional().describe("可选目标子 iframe（编号/名称/URL 片段）"),
        clear: z.boolean().optional().describe("输入前是否先清空现有内容"),
        submit: z.boolean().optional().describe("输入完成后是否自动按 Enter 提交"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ text, ref, selector, frame, clear, submit, tabId }) =>
      runBrowserTool({ action: "type", text, ref, selector, frame, clear, submit, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已输入"} · 当前页面: ${res.url}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_select",
    {
      title: "选择下拉框选项",
      description: descFor("browser_select"),
      inputSchema: {
        ref: z.string().optional().describe("来自 browser_snapshot 的 <select> 元素 ref（优先使用）"),
        selector: z.string().optional().describe("备用 CSS 选择器"),
        frame: z.string().optional().describe("可选目标子 iframe（编号/名称/URL 片段）"),
        value: z.string().optional().describe("按 option 的 value 属性匹配"),
        label: z.string().optional().describe("按 option 的可见文本匹配"),
        index: z.number().int().min(0).optional().describe("按 0 起始的选项索引匹配"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ ref, selector, frame, value, label, index, tabId }) =>
      runBrowserTool({ action: "select", ref, selector, frame, value, label, index, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已选择选项"} · 当前页面: ${res.url}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_upload",
    {
      title: "上传本地文件",
      description: descFor("browser_upload"),
      inputSchema: {
        paths: z
          .array(z.string().min(1))
          .min(1)
          .describe("要上传的本地文件路径列表（支持绝对路径或相对当前工作区的路径）"),
        ref: z.string().optional().describe("来自 browser_snapshot 的文件输入框 ref（优先使用）"),
        selector: z.string().optional().describe("备用 CSS 选择器（如 input[type='file']）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ paths, ref, selector, tabId }) =>
      runBrowserTool({ action: "upload", paths, ref, selector, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已设置上传文件"} · 当前页面: ${res.url}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_press",
    {
      title: "发送键盘按键或组合键",
      description: descFor("browser_press"),
      inputSchema: {
        key: z
          .string()
          .min(1)
          .describe("按键或组合键（如 Enter / Escape / Tab / F5 / Control+a / Shift+Tab / Meta+k / Alt+ArrowLeft）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ key, tabId }) =>
      runBrowserTool({ action: "press", key, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: res.detail || `已发送按键 ${key}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_drag",
    {
      title: "拖拽网页元素",
      description: descFor("browser_drag"),
      inputSchema: {
        fromRef: z.string().optional().describe("起点元素 ref（来自 browser_snapshot，优先使用）"),
        fromSelector: z.string().optional().describe("起点备用 CSS 选择器"),
        toRef: z.string().optional().describe("终点元素 ref（来自 browser_snapshot，优先使用）"),
        toSelector: z.string().optional().describe("终点备用 CSS 选择器"),
        steps: z.number().int().min(2).max(30).optional().describe("平滑插值步数（默认 10）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ fromRef, fromSelector, toRef, toSelector, steps, tabId }) =>
      runBrowserTool({ action: "drag", fromRef, fromSelector, toRef, toSelector, steps, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || "已拖拽"} · 当前页面: ${res.url}` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_dialog",
    {
      title: "处理网页原生弹窗",
      description: descFor("browser_dialog"),
      inputSchema: {
        accept: z.boolean().describe("true 为确定/接受，false 为取消/关闭"),
        promptText: z.string().optional().describe("当弹窗为 prompt 时输入的文本"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ accept, promptText, tabId }) =>
      runBrowserTool({ action: "dialog", accept, promptText, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: res.detail || (accept ? "已确定弹窗" : "已取消弹窗") }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_scroll",
    {
      title: "滚动网页",
      description: descFor("browser_scroll"),
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]).describe("滚动方向"),
        amount: z.number().int().min(80).max(2400).optional().describe("滚动像素距离（默认 560）"),
        ref: z.string().optional().describe("可选指定滚动容器内某元素的 ref"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ direction, amount, ref, tabId }) =>
      runBrowserTool({ action: "scroll", direction, amount, ref, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: res.detail || `已向 ${direction} 滚动` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_navigate",
    {
      title: "浏览器导航",
      description: descFor("browser_navigate"),
      inputSchema: {
        direction: z.enum(["back", "forward", "reload", "hard_reload"]).describe("导航动作"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ direction, tabId }) =>
      runBrowserTool({ action: "navigate", direction, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [{ type: "text", text: `${res.detail || direction} · ${res.title} (${res.url})` }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_console",
    {
      title: "读取控制台与网络日志",
      description: descFor("browser_console"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID"),
        level: z.enum(["all", "warn", "error"]).optional().describe("日志级别过滤（默认 all）"),
        limit: z.number().int().min(1).max(200).optional().describe("最多返回条数（默认 50）"),
        includeNetworkErrors: z.boolean().optional().describe("是否同时返回 4xx/5xx 与失败请求（默认 true）"),
        includeNetworkRequests: z
          .boolean()
          .optional()
          .describe("是否额外返回近期网络请求摘要（含 2xx/3xx 成功请求，默认 false 以节省 Token）"),
        networkFilter: z
          .enum(["api", "all"])
          .optional()
          .describe("近期网络请求过滤范围：api（默认，仅 Fetch/XHR/Document 与异常请求）或 all（全部资源）"),
        clear: z.boolean().optional().describe("读取后是否清空缓冲区"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, level, limit, includeNetworkErrors, includeNetworkRequests, networkFilter, clear }) =>
      runBrowserTool(
        {
          action: "console",
          tabId,
          level,
          limit,
          includeNetworkErrors,
          includeNetworkRequests,
          networkFilter,
          clear,
        },
        (raw) => {
          const res = raw as BrowserConsoleResult;
          const lines: string[] = [`# Browser Diagnostics [${res.tabId}] (${res.url})`];
          if (res.consoleEntries.length === 0) {
            lines.push("Console: (no matching entries)");
          } else {
            lines.push(`Console (${res.consoleEntries.length}):`);
            for (const e of res.consoleEntries) {
              const loc = e.url ? ` (${e.url}${e.line ? `:${e.line}` : ""})` : "";
              lines.push(`- [${e.level.toUpperCase()}] ${e.text}${loc}`);
            }
          }
          if (res.networkErrors.length > 0) {
            lines.push(`Network errors (${res.networkErrors.length}):`);
            for (const n of res.networkErrors) {
              lines.push(`- [${n.method} ${n.status ?? "ERR"}] ${n.url} — ${n.errorText}`);
            }
          }
          if (res.networkRequests && res.networkRequests.length > 0) {
            lines.push(`Network requests (${res.networkRequests.length}):`);
            for (const r of res.networkRequests) {
              const timing = typeof r.durationMs === "number" ? ` (${r.durationMs}ms)` : "";
              const kind = r.resourceType ? ` [${r.resourceType}]` : "";
              const statusStr = r.status !== null ? String(r.status) : `ERR: ${r.errorText ?? "failed"}`;
              lines.push(`- [#${r.id} ${r.method} ${statusStr}]${kind} ${r.url}${timing}`);
            }
          } else if (includeNetworkRequests) {
            lines.push("Network requests: (no matching requests)");
          }
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: { ...res },
          };
        },
      ),
  );

  registerStudioTool(
    "browser_network_body",
    {
      title: "读取接口响应体",
      description: descFor("browser_network_body"),
      inputSchema: {
        requestId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("来自 browser_console({ includeNetworkRequests: true }) 的请求编号 #id"),
        urlIncludes: z
          .string()
          .optional()
          .describe("按 URL 子串匹配最近一条已捕获请求（如 \"/api/pools\"）"),
        maxChars: z
          .number()
          .int()
          .min(256)
          .max(16000)
          .optional()
          .describe("最大返回字符数（默认 4000，上限 16000）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ requestId, urlIncludes, maxChars, tabId }) =>
      runBrowserTool({ action: "network_body", requestId, urlIncludes, maxChars, tabId }, (raw) => {
        const res = raw as BrowserNetworkBodyResult;
        const header = [
          `# Network Response Body [#${res.requestId} ${res.method} ${res.status ?? "ERR"}]`,
          `URL: ${res.url}`,
          ...(res.mimeType ? [`MIME: ${res.mimeType}`] : []),
          "",
          res.body,
        ].join("\n");
        return {
          content: [{ type: "text", text: header }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_eval",
    {
      title: "页面脚本求值",
      description: descFor("browser_eval"),
      inputSchema: {
        expression: z.string().min(1).describe("在页面上下文求值的 JS 表达式（返回可 JSON 序列化的值）"),
        frame: z.string().optional().describe("可选目标子 iframe（编号/名称/URL 片段）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ expression, frame, tabId }) =>
      runBrowserTool({ action: "eval", expression, frame, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        const formatted = typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2);
        return {
          content: [{ type: "text", text: formatted ?? "undefined" }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_screenshot",
    {
      title: "页面按需截图",
      description: descFor("browser_screenshot"),
      inputSchema: {
        tabId: z.string().optional().describe("可选标签页 ID"),
        fullPage: z.boolean().optional().describe("是否截取整页长图（默认仅可视区域）"),
        maxWidth: z.number().int().min(480).max(1920).optional().describe("最大宽度像素（默认 1280）"),
        quality: z.number().int().min(35).max(92).optional().describe("JPEG 压缩质量（默认 68）"),
      },
      annotations: { ...STUDIO_READONLY_ANNOTATIONS, openWorldHint: true },
    },
    async ({ tabId, fullPage, maxWidth, quality }) =>
      runBrowserTool({ action: "screenshot", tabId, fullPage, maxWidth, quality }, (raw) => {
        const res = raw as BrowserScreenshotResult;
        return {
          content: [
            { type: "image", data: res.base64, mimeType: res.mimeType },
            {
              type: "text",
              text: `已截取 [${res.tabId}] ${res.title} (${res.url}) · ${res.width}x${res.height} ${res.mimeType}`,
            },
          ],
          structuredContent: {
            tabId: res.tabId,
            url: res.url,
            title: res.title,
            mimeType: res.mimeType,
            width: res.width,
            height: res.height,
          },
        };
      }),
  );

  registerStudioTool(
    "browser_tabs",
    {
      title: "管理浏览器标签页",
      description: descFor("browser_tabs"),
      inputSchema: {
        op: z.enum(["list", "select", "close"]).describe("操作类型：list / select / close"),
        tabId: z.string().optional().describe("select 或 close 时的目标标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ op, tabId }) =>
      runBrowserTool({ action: "tabs", op, tabId }, (raw) => {
        const res = raw as {
          tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>;
          activeTabId: string | null;
        };
        const summary =
          res.tabs.length === 0
            ? "当前没有打开的浏览器标签页。"
            : res.tabs.map((t) => `- ${t.active ? "*" : " "} [${t.tabId}] ${t.title} (${t.url})`).join("\n");
        return {
          content: [{ type: "text", text: summary }],
          structuredContent: { ...res },
        };
      }),
  );

  registerStudioTool(
    "browser_request_human",
    {
      title: "请求人工接管浏览器",
      description: descFor("browser_request_human"),
      inputSchema: {
        reason: z.string().min(1).describe("向用户说明需要其手动完成什么（例如登录、验证码、敏感确认）"),
        tabId: z.string().optional().describe("可选标签页 ID"),
      },
      annotations: BROWSER_INTERACTIVE_ANNOTATIONS,
    },
    async ({ reason, tabId }) =>
      runBrowserTool({ action: "request_human", reason, tabId }, (raw) => {
        const res = raw as BrowserActionResult;
        return {
          content: [
            {
              type: "text",
              text: `${res.detail} 请等待用户回复确认完成后再继续后续操作。`,
            },
          ],
          structuredContent: { ...res },
        };
      }),
  );
}
