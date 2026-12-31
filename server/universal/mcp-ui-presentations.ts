/**
 * Generative UI, structured interactive card, React sandbox, form, and
 * editorial diagram MCP tool registrations for `studio-ui`.
 */
import { z } from "zod";
import {
  applyGenUiPatch,
  normalizeGenUiChrome,
  normalizeGenUiSpec,
  repairAndValidateGenUiSpec,
  type PresentGenUiSpecEnvelope,
} from "../../shared/gen-ui";
import {
  presentResultId,
  PRESENT_SCHEMA_VERSION,
  type PresentResultKind,
} from "../../src/lib/present-result";
import { errorMessage } from "./errors";
import { getStudioToolDescriptor } from "./studio-tools";
import {
  cacheGenUiEnvelope,
  getCachedGenUiEnvelope,
  type RegisterStudioToolFn,
} from "./mcp-ui-types";

/** Reject empty rich-card payloads before they reach the chat as dead cards. */
function interactiveCardDataIssue(kind: string, data: unknown): string | null {
  const rec =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  const list = (key: string): unknown[] =>
    rec && Array.isArray(rec[key]) ? (rec[key] as unknown[]) : [];

  if (kind === "decision" && list("options").length < 2) {
    return "show_interactive_card/decision 至少需要 2 个 options；权限审批或简单是/否确认请走 ACP 原生 session/request_permission，不要用本工具。";
  }
  if (kind === "checklist" && list("items").length < 1) {
    return "show_interactive_card/checklist 至少需要 1 个 items；数据为空时不要调用本工具。";
  }
  if (kind === "metrics" && list("metrics").length < 1) {
    return "show_interactive_card/metrics 至少需要 1 个 metrics；数据为空时不要调用本工具。";
  }
  if (kind === "form" && list("fields").length < 1) {
    return "show_interactive_card/form 至少需要 1 个 fields；只收集少量参数时优先用 ACP elicitation 或 prompt_form。";
  }
  return null;
}

/** Reject empty diagram payloads with an actionable schema hint before rendering blank SVGs. */
function editorialDiagramDataIssue(
  diagramType: "architecture" | "sequence" | "flowchart" | "quadrant" | "timeline" | "mindmap",
  data: unknown,
): string | null {
  const rec =
    data !== null && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  if (!rec) {
    return `render_editorial_diagram/${diagramType} 的 data 必须是对象。`;
  }
  const list = (key: string): unknown[] =>
    Array.isArray(rec[key]) ? (rec[key] as unknown[]) : [];

  if (diagramType === "flowchart") {
    if (list("steps").length < 1 && list("nodes").length < 1) {
      return 'render_editorial_diagram/flowchart 至少需要 1 个 steps（或 nodes），示例：{"steps":[{"id":"s1","label":"开始","status":"completed"},{"id":"s2","label":"处理","status":"active"}],"connections":[{"from":"s1","to":"s2","label":"下一步"}]}';
    }
  } else if (diagramType === "architecture") {
    if (list("layers").length < 1) {
      return 'render_editorial_diagram/architecture 至少需要 1 个 layers，示例：{"layers":[{"id":"app","title":"应用层","nodes":[{"id":"web","label":"Web UI"}]}],"connections":[]}';
    }
  } else if (diagramType === "sequence") {
    if (list("messages").length < 1 && list("steps").length < 1) {
      return 'render_editorial_diagram/sequence 至少需要 1 个 messages，示例：{"participants":[{"id":"c","label":"客户端"},{"id":"s","label":"服务端"}],"messages":[{"from":"c","to":"s","label":"请求"}]}';
    }
  } else if (diagramType === "quadrant") {
    if (list("items").length < 1) {
      return 'render_editorial_diagram/quadrant 至少需要 1 个 items，示例：{"xAxis":{"low":"低成本","high":"高成本"},"yAxis":{"low":"低收益","high":"高收益"},"items":[{"label":"方案A","quadrant":2}]}';
    }
  } else if (diagramType === "timeline") {
    if (list("milestones").length < 1) {
      return 'render_editorial_diagram/timeline 至少需要 1 个 milestones，示例：{"milestones":[{"date":"Phase 1","title":"里程碑","status":"active"}]}';
    }
  } else if (diagramType === "mindmap") {
    const root = rec.root ?? rec.tree;
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      return 'render_editorial_diagram/mindmap 需要对象字段 root（或 tree），示例：{"root":{"label":"主题","children":[{"label":"分支1"}]}}';
    }
  }
  return null;
}

export function registerPresentationTools(registerStudioTool: RegisterStudioToolFn): void {
  // 0. 声明式 Generative UI（扁平元素表 + 34 组件 + 0ms 本地 computed/visibleWhen）
  registerStudioTool(
    "present_gen_ui",
    {
      description: getStudioToolDescriptor("present_gen_ui")!.description,
      inputSchema: {
        title: z.string().describe("视图标题"),
        summary: z.string().optional().describe("简短副标题或摘要说明"),
        chrome: z
          .enum(["card", "minimal", "bare"])
          .optional()
          .describe("外框样式：card（默认带标题栏）、minimal（轻量）、bare（无外框）"),
        submitLabel: z.string().optional().describe("可选默认提交按钮文案"),
        spec: z
          .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()])
          .describe(
            "声明式 GenUI 规格，支持三种写法（均兼容 JSON 字符串）：\n" +
              "1) 单组件简写：`{ type, ...props }`；2) 组件数组或嵌套树：`[ { type, ... }, ... ]`；3) 带状态的扁平图：`{ root, elements, state?, computed?, sharedScope? }`。\n" +
              "常用原语字段速查（可自由组合，字段写在 props 或节点顶层均可）：\n" +
              '- 对比/表格: Compare { items:[{ title, subtitle?, badge?, pros?:[], cons?:[], metrics?:[{ label, value }] }] }; Table/Matrix { columns:[], rows:[[]] }\n' +
              '- 图表/热力图: Chart { chartType:"bar"|"stackedBar"|"horizontalBar"|"line"|"area"|"donut"|"pie", title?, categories?:[], series?:[{ name, data:[] }] 或 data:[{ label, value }] }; Heatmap { values:number[][], rowLabels?, colLabels?, scale?:"sequential"|"diverging" }\n' +
              '- 分层导览: Tabs { items:[{ id, label, content? }], children?:[...] }; Accordion { items:[{ title, content }] }; Stepper { steps:[{ title, description?, status? }] }; Tree { nodes:[{ label, detail?, children? }] }; Timeline { items:[{ time?, title, description?, status? }] }\n' +
              '- 信息/视觉: Stack { direction?:"vertical"|"horizontal", gap? }; Grid { columns:1..4 }; Card { title?, description? }; Metric { label, value, delta?, tone? }; KeyValue { items:[{ key, value }] }; Progress { label, value, max? }; Callout { title?, content, tone? }; FlipCard { front, back }; Math { formula }; SvgVisual { svg, title? }\n' +
              '- 交互控件（配合 state + computed 实现 0ms 本地响应）: Slider { id, label, min, max, step }; Switch { id, label }; Segmented/Select { id, label?, options:[] }; Checklist { id, items:[] }; Quiz { question, options:[], answer, explanation? }; ActionChips { items:[{ label, prompt }] }',
          ),
      },
    },
    async ({ title, summary, chrome, submitLabel, spec }) => {
      let rawSpec: unknown = spec;
      if (typeof rawSpec === "string") {
        try {
          rawSpec = JSON.parse(rawSpec);
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `present_gen_ui 参数 spec 不是合法 JSON：${errorMessage(err)}`,
              },
            ],
          };
        }
      }

      const normalized = normalizeGenUiSpec(rawSpec);
      if (!normalized.ok) {
        const detail = normalized.diagnostics
          .slice(0, 4)
          .map((d) => `${d.path}: ${d.message}${d.hint ? `（${d.hint}）` : ""}`)
          .join("\n");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `present_gen_ui 校验失败：${normalized.error}${detail ? `\n${detail}` : ""}`,
            },
          ],
        };
      }

      const { spec: finalSpec, repairs, issues } = repairAndValidateGenUiSpec(normalized.value);
      const cleanTitle = title.trim() || "交互视图";
      const cleanSummary = summary?.trim() || undefined;
      const cleanChrome = normalizeGenUiChrome(chrome);
      const cleanSubmitLabel = submitLabel?.trim() || undefined;
      const canonical = JSON.stringify({ title: cleanTitle, spec: finalSpec });
      const id = presentResultId("gen-ui", canonical);

      const envelope: PresentGenUiSpecEnvelope = {
        id,
        title: cleanTitle,
        summary: cleanSummary,
        chrome: cleanChrome,
        submitLabel: cleanSubmitLabel,
        spec: finalSpec,
      };
      cacheGenUiEnvelope(envelope);

      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        kind: "gen-ui",
        ...envelope,
      };

      const notes: string[] = [];
      if (normalized.warnings && normalized.warnings.length > 0) {
        notes.push(...normalized.warnings.slice(0, 3).map((w) => w.message));
      }
      if (repairs.length > 0) {
        notes.push(`已自动修正 ${repairs.length} 处展示配置`);
      }
      if (issues.length > 0) {
        notes.push(
          ...issues
            .slice(0, 2)
            .map((issue) => `${issue.path}: ${issue.message}${issue.hint ? `（${issue.hint}）` : ""}`),
        );
      }
      const warningsNote = notes.length > 0 ? `（注意：${notes.join("；")}）` : "";

      return {
        content: [
          {
            type: "text",
            text: `[Present: gen-ui] 声明式交互视图已生成（id=${id}，标题="${cleanTitle}"，共 ${Object.keys(finalSpec.elements).length} 个组件）${warningsNote}。如需局部更新，请调用 patch_gen_ui({ id: "${id}", ... })。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );

  // 0.5 增量局部更新已渲染的声明式 GenUI 视图
  registerStudioTool(
    "patch_gen_ui",
    {
      description: getStudioToolDescriptor("patch_gen_ui")!.description,
      inputSchema: {
        id: z.string().describe("要更新的 GenUI 视图 id（由 present_gen_ui 返回）"),
        title: z.string().optional().describe("可选更新标题"),
        summary: z.string().nullable().optional().describe("可选更新摘要（传 null 清除）"),
        chrome: z.enum(["card", "minimal", "bare"]).nullable().optional().describe("可选更新外框样式"),
        root: z.string().optional().describe("可选替换根节点 id"),
        state: z.record(z.string(), z.unknown()).optional().describe("合并更新的交互状态键值"),
        computed: z.record(z.string(), z.string().nullable()).optional().describe("合并或删除（null）衍生表达式"),
        upsertElements: z.record(z.string(), z.unknown()).optional().describe("新增或替换的元素映射"),
        removeElements: z.array(z.string()).optional().describe("需要移除的元素 id 列表"),
        submitLabel: z.string().nullable().optional().describe("可选更新提交按钮文案"),
      },
    },
    async ({ id, title, summary, chrome, root, state, computed, upsertElements, removeElements, submitLabel }) => {
      const existing = getCachedGenUiEnvelope(id);
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `未找到 id="${id}" 对应的声明式 GenUI 视图（可能已过期或宿主重启），请直接调用 present_gen_ui 渲染完整视图。`,
            },
          ],
        };
      }

      const patched = applyGenUiPatch(existing, {
        title,
        summary,
        chrome,
        root,
        state,
        computed,
        upsertElements,
        removeElements,
        submitLabel,
      });

      if (!patched.ok) {
        const detail = patched.diagnostics
          .slice(0, 4)
          .map((d) => `${d.path}: ${d.message}`)
          .join("\n");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `patch_gen_ui 校验失败：${patched.error}${detail ? `\n${detail}` : ""}`,
            },
          ],
        };
      }

      const { spec: repairedSpec, repairs: patchRepairs } = repairAndValidateGenUiSpec(
        patched.value.spec,
      );
      const updatedEnvelope: PresentGenUiSpecEnvelope = {
        ...patched.value,
        spec: repairedSpec,
      };
      cacheGenUiEnvelope(updatedEnvelope);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        kind: "gen-ui",
        patchedFromId: id,
        ...updatedEnvelope,
      };
      const repairNote =
        patchRepairs.length > 0 ? `（已自动修正 ${patchRepairs.length} 处展示配置）` : "";
      return {
        content: [
          {
            type: "text",
            text: `[Present: gen-ui] 已增量更新交互视图（id=${id}，标题="${updatedEnvelope.title}"，共 ${Object.keys(repairedSpec.elements).length} 个组件）${repairNote}。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );

  // 1. 结构化富交互卡片（决策、指标、核对清单、表单）
  registerStudioTool(
    "show_interactive_card",
    {
      description: getStudioToolDescriptor("show_interactive_card")!.description,
      inputSchema: {
        title: z.string().describe("卡片展示标题"),
        cardType: z
          .enum(["decision", "metrics", "checklist", "form"])
          .describe("卡片种类：decision(方案决策)、metrics(关键指标与对比)、checklist(步骤勾选清单)、form(通用表单)"),
        description: z.string().optional().describe("卡片简要说明或辅助文案"),
        data: z
          .union([z.record(z.string(), z.unknown()), z.array(z.unknown()), z.string()])
          .describe(
            "卡片核心数据结构（严禁留空；空数据会直接返回工具错误）：\n" +
              "- decision: { options: [{ id: 'opt1', label: '方案名', description: '说明', recommended: true, badge: '推荐' }] }\n" +
              "- checklist: { items: [{ id: 't1', title: '任务标题', checked: false, description: '说明' }] }\n" +
              "- metrics: { metrics: [{ label: '指标名', value: '100ms', change: '+5%', status: 'good' }] }\n" +
              "- form: { fields: [{ id: 'action', label: '操作名称', type: 'text', placeholder: '请输入' }] }",
          ),
      },
    },
    async ({ title, cardType, description, data }) => {
      let normalizedData: unknown = data;
      if (typeof normalizedData === "string") {
        try {
          normalizedData = JSON.parse(normalizedData);
        } catch {}
      }
      if (Array.isArray(normalizedData)) {
        if (cardType === "decision") normalizedData = { options: normalizedData };
        else if (cardType === "form") normalizedData = { fields: normalizedData };
        else if (cardType === "metrics") normalizedData = { metrics: normalizedData };
        else if (cardType === "checklist") normalizedData = { items: normalizedData };
      }

      const issue = interactiveCardDataIssue(cardType, normalizedData);
      if (issue) {
        return { content: [{ type: "text", text: issue }], isError: true };
      }

      const canonical = JSON.stringify({ title, cardType, data: normalizedData });
      const id = presentResultId(cardType as PresentResultKind, canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: cardType,
        cardType,
        title,
        description,
        data: normalizedData,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: ${cardType}] 呈现数据已生成（id=${id}，标题="${title}"），等待客户端渲染与用户交互。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );

  // 2. 自由 React / HTML 沙箱预览
  registerStudioTool(
    "render_react_sandbox",
    {
      description: getStudioToolDescriptor("render_react_sandbox")!.description,
      inputSchema: {
        title: z.string().describe("沙箱组件原型标题"),
        code: z.string().describe("完整的 React TSX/JSX 代码或 HTML+JS 原型代码"),
        template: z
          .enum(["react", "html"])
          .default("react")
          .describe("组件模板类型：'react'（自动注入 React/Tailwind 运行时）或 'html'"),
        description: z.string().optional().describe("组件功能与交互亮点说明"),
      },
    },
    async ({ title, code, template, description }) => {
      const canonical = JSON.stringify({ title, code, template });
      const id = presentResultId("react-artifact", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "react-artifact",
        title,
        description,
        code,
        template,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: react-artifact] 沙箱组件数据已生成（id=${id}，标题="${title}"），等待客户端隔离加载。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );

  // 3. 人机协同表单输入
  registerStudioTool(
    "prompt_form",
    {
      description: getStudioToolDescriptor("prompt_form")!.description,
      inputSchema: {
        title: z.string().describe("表单标题"),
        description: z.string().optional().describe("表单目的说明与操作指引"),
        submitLabel: z.string().default("提交并继续").describe("提交按钮文字"),
        fields: z
          .array(
            z.object({
              id: z.string().describe("字段 key"),
              label: z.string().describe("字段标签"),
              type: z
                .enum(["text", "number", "select", "checkbox", "textarea"])
                .default("text")
                .describe("字段输入控件类型"),
              placeholder: z.string().optional().describe("占位提示文本"),
              options: z.array(z.string()).optional().describe("select 类型的候选项列表"),
              defaultValue: z.unknown().optional().describe("默认填充值"),
              required: z.boolean().default(false).describe("是否必填"),
            }),
          )
          .describe("待填写的表单字段集合"),
      },
    },
    async ({ title, description, submitLabel, fields }) => {
      const canonical = JSON.stringify({ title, fields });
      const id = presentResultId("form", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "form",
        title,
        description,
        submitLabel,
        fields,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: form] 表单数据已生成（id=${id}，共 ${fields.length} 个字段），等待客户端渲染与用户填写。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );

  // 4. 出版级精美图表（Editorial Diagram - Architecture, Sequence, Flowchart, Quadrant, Timeline, Mindmap）
  registerStudioTool(
    "render_editorial_diagram",
    {
      description: getStudioToolDescriptor("render_editorial_diagram")!.description,
      inputSchema: {
        title: z.string().describe("图表主标题"),
        description: z.string().optional().describe("图表副标题或背景说明"),
        diagramType: z
          .enum(["architecture", "sequence", "flowchart", "quadrant", "timeline", "mindmap"])
          .describe(
            "图表类型：mindmap(可折叠思维导图)、architecture(系统架构与分层容器)、sequence(交互时序图)、flowchart(流程与状态机)、quadrant(四象限技术选型/决策矩阵)、timeline(演进里程碑)",
          ),
        theme: z
          .enum(["light", "dark", "system"])
          .default("system")
          .describe("图表主题：light(浅色纸面风格)、dark(深色黑曜石风格)、system(跟随主界面)"),
        accent: z
          .enum(["emerald", "blue", "indigo", "violet", "amber", "rose", "cyan"])
          .default("emerald")
          .describe("单一聚焦主强调色（遵循 1-Accent 聚焦原则，仅用于凸显核心路径或高亮节点）"),
        data: z
          .union([z.record(z.string(), z.unknown()), z.string()])
          .describe(
            "结构化图表数据（对象或 JSON 字符串，严禁传空对象）：\n" +
              '- flowchart: { steps: [{ id, label, description?, status?: "completed"|"active"|"pending" }], connections?: [{ from, to, label? }] }（也兼容 nodes/edges）\n' +
              "- architecture: { layers: [{ id, title, nodes: [{ id, label, subtext?, highlighted? }] }], connections?: [{ from, to, label? }] }\n" +
              "- sequence: { participants: [{ id, label }], messages: [{ from, to, label, dashed?, highlighted? }] }\n" +
              "- quadrant: { xAxis: { low, high }, yAxis: { low, high }, items: [{ label, quadrant: 1|2|3|4, highlighted? }] }\n" +
              '- timeline: { milestones: [{ date, title, description?, status?: "completed"|"active"|"pending" }] }\n' +
              "- mindmap: { root: { label, description?, children?: [...] } }",
          ),
      },
    },
    async ({ title, diagramType, description, theme, accent, data }) => {
      let normalizedData: unknown = data;
      if (typeof normalizedData === "string") {
        try {
          normalizedData = JSON.parse(normalizedData);
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `render_editorial_diagram 参数 data 不是合法 JSON：${errorMessage(err)}`,
              },
            ],
          };
        }
      }
      const issue = editorialDiagramDataIssue(diagramType, normalizedData);
      if (issue) {
        return {
          isError: true,
          content: [{ type: "text", text: issue }],
        };
      }
      const cleanData = normalizedData as Record<string, unknown>;
      const canonical = JSON.stringify({ title, diagramType, data: cleanData });
      const id = presentResultId("diagram", canonical);
      const presentPayload = {
        schemaVersion: PRESENT_SCHEMA_VERSION,
        id,
        kind: "diagram",
        title,
        description,
        diagramType,
        theme,
        accent,
        data: cleanData,
      };
      return {
        content: [
          {
            type: "text",
            text: `[Present: diagram-${diagramType}] 矢量图表数据已生成（id=${id}，标题="${title}"），等待客户端渲染呈现。`,
          },
        ],
        structuredContent: presentPayload,
      };
    },
  );
}
