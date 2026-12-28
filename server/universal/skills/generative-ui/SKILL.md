---
name: generative-ui
title: 生成式富交互卡片、GenUI 视图与沙箱规范 (Generative UI Guidelines)
description: 指导智能体以「形式服从内容结构」的启发式原则，自由组合声明式 GenUI（34 种原语）、结构化卡片、矢量图表与预编译 React 沙箱，打造多样且高密度的交互表达。
---

# 生成式交互视图与沙箱创作指南 (Generative UI Guidelines)

## 核心原则：形式服从内容结构，鼓励多样表达

- **文字最清晰时直接用 Markdown**：简短回答、常规代码解释与改动摘要无需额外包装。
- **跳出单一图表惯性，自主选择最贴合的载体**：当信息本身具备**并排对比、数据分布/趋势、多维度分层、互动探索、因果推演或定制演示**特征时，根据内容自然挑选并自由组合：
  - **声明式 GenUI**（`present_gen_ui` / `patch_gen_ui` 或正文流式 ```` ```gen-ui ````）：34 种主题自适应原语可自由混搭，从单组件卡片到带 0ms 本地计算的交互面板都适用。
  - **出版级矢量图表**（`render_editorial_diagram`，详见 `diagram-design`）：适合流程、分层架构、调用时序、四象限、里程碑与思维导图。
  - **轻量结构化卡片与表单**（`show_interactive_card` / `prompt_form`）：适合快速拍板（`decision`）、核对清单（`checklist`）、轻量指标（`metrics`）或多字段收集。
  - **自由交互沙箱**（`render_react_sandbox`）：适合定制动态可视化、动画演示、画布实验或独立微工具（服务端 `sucrase` 预编译 TSX/HTML，自动同步宿主主题变量）。

---

## 一、三种零阻力写法（声明式 GenUI）

`present_gen_ui` 的 `spec` 与正文 ```` ```gen-ui ```` 均同时兼容以下三种形态：

1. **单组件简写**（无需手写 `root` / `elements` 骨架）：直接传 `{ type, ...props }`
2. **组件数组 / 嵌套树**：直接传 `[ { type: "Metric", ... }, { type: "Chart", ... } ]` 或带嵌套 `children` 的对象，自动包装为垂直 `Stack`
3. **带交互状态的扁平图**：`{ root, elements, state?, computed?, sharedScope? }`（支持 0ms 本地 `computed` 公式、`visibleWhen` 条件显隐、`{{expr}}` 插值与同消息 `sharedScope` 状态联动）

`computed` 支持算术/比较/三元、数组下标 `[v0, v1, ...][k]`、`Math.*` 以及 `sum`/`avg`/`min`/`max`/`round`/`clamp`/`pct`/`count`/`has`/`if`/`at`/`pick`（多分支查表优先用数组下标或 `pick(k, v0, v1, ...)`）。

---

## 二、34 种内置原语速查

- **布局与容器**：
  - `Stack`（`direction?: "vertical"|"horizontal"`, `gap?`）
  - `Grid`（`columns: 1..4`）
  - `Card`（`title?`, `description?`）
  - `Tabs`（`items: [{ id, label, content?, childId? }]` 或配合 `children` 按序映射各标签页内容）
  - `Accordion`（`items: [{ title, content }]`）
  - `Stepper`（`steps: [{ title, description?, status?: "completed"|"active"|"pending" }]`）
  - `Separator`
- **信息与视觉**：
  - `Text`（`content`, `variant?: "title"|"subtitle"|"body"|"muted"|"code"`）
  - `Badge`（`text`, `tone?: "default"|"success"|"warning"|"destructive"|"outline"`）
  - `Callout`（`title?`, `content`, `tone?: "info"|"success"|"warning"|"destructive"`）
  - `Metric`（`label`, `value`, `delta?`, `hint?`, `tone?`）
  - `KeyValue`（`items: [{ key, value }]`）
  - `Progress`（`label`, `value`, `max?`）
  - `FlipCard`（`front`, `back`, `hint?`）
  - `Math`（`formula`, `inline?` — KaTeX 渲染）
  - `CodeBlock`（`code`, `language?`, `title?`）
  - `SvgVisual`（`svg`, `title?`, `caption?` — 白名单安全矢量，支持 `{{expr}}`，使用 `hsl(var(--card))` / `hsl(var(--foreground))` / `hsl(var(--primary))` 语义色）
- **对比、数据与结构**：
  - `Compare`（`items: [{ title, subtitle?, badge?, pros?: string[], cons?: string[], metrics?: [{ label, value }] }]`）
  - `Chart`（`chartType: "bar"|"stackedBar"|"horizontalBar"|"line"|"area"|"donut"|"pie"`, `title?`, `categories?`, `series?: [{ name, data: number[] }]` 或 `data: [{ label, value }]`）
  - `Heatmap`（`title?`, `values: number[][]` 或一维数组+`columns`, `rowLabels?`, `colLabels?`, `scale?: "diverging"|"sequential"`, `precision?`, `caption?`）
  - `Table` / `Matrix`（`columns: string[]`, `rows: string[][]`）
  - `Timeline`（`items: [{ time?, title, description?, status? }]`）
  - `Tree`（`nodes: [{ label, detail?, badge?, children? }]`）
  - `Diagram`（`code` Mermaid）
- **0ms 交互控件**：
  - `Slider`（`id`, `label`, `min`, `max`, `step`）、`Switch`（`id`, `label`）、`Segmented` / `Select`（`id`, `label?`, `options`）、`Input`（`id`, `label?`, `placeholder?`）
  - `Checklist`（`id`, `items`）、`Quiz`（`question`, `options`, `answer`, `explanation?`）、`Button`（`label`, `action: "submit"|"reset"|"set"`, `payload?`）
  - `ActionChips`（`items: [{ label, prompt }]` — 点击一键追问）

---

## 三、多样化组合范式（领域中立参考，可任意混搭）

### 范式 A：并排对比 + 分层切换（单组件或嵌套树）
```json
{
  "type": "Tabs",
  "props": {
    "items": [
      { "id": "cmp", "label": "特性对比" },
      { "id": "detail", "label": "关键差异表" }
    ]
  },
  "children": [
    {
      "type": "Compare",
      "props": {
        "items": [
          { "title": "方案 A", "badge": "轻量", "pros": ["实现简单", "开销低"], "cons": ["扩展性有限"], "metrics": [{ "label": "复杂度", "value": "低" }] },
          { "title": "方案 B", "badge": "完整", "pros": ["能力丰富", "可演进"], "cons": ["接入成本略高"], "metrics": [{ "label": "复杂度", "value": "中" }] }
        ]
      }
    },
    {
      "type": "Table",
      "props": {
        "columns": ["维度", "方案 A", "方案 B"],
        "rows": [["协议头开销", "极小", "可变"], ["错误诊断", "基础", "详细原因码"]]
      }
    }
  ]
}
```

### 范式 B：数据趋势 / 分布可视化 + 指标摘要（数组简写）
```json
[
  {
    "type": "Grid",
    "props": { "columns": 3 },
    "children": [
      { "type": "Metric", "props": { "label": "基线", "value": "12 ms" } },
      { "type": "Metric", "props": { "label": "中负载", "value": "18 ms", "delta": "+50%" } },
      { "type": "Metric", "props": { "label": "高负载", "value": "29 ms", "tone": "warning" } }
    ]
  },
  {
    "type": "Chart",
    "props": {
      "chartType": "bar",
      "title": "各档位对比",
      "categories": ["档位 1", "档位 2", "档位 3"],
      "series": [{ "name": "延迟 (ms)", "data": [12, 18, 29] }]
    }
  }
]
```

### 范式 C：0ms 本地交互推演 + 一键延伸（扁平图 + `computed`）
```json
{
  "root": "main",
  "state": { "scale": 2, "mode": "balanced" },
  "computed": { "est": "scale * (mode == 'fast' ? 1.5 : 1.0)" },
  "elements": {
    "main": { "type": "Stack", "props": { "gap": "md" }, "children": ["ctl", "res", "next"] },
    "ctl": { "type": "Grid", "props": { "columns": 2 }, "children": ["s1", "seg"] },
    "s1": { "type": "Slider", "props": { "id": "scale", "label": "规模系数", "min": 1, "max": 10, "step": 1 } },
    "seg": { "type": "Segmented", "props": { "id": "mode", "label": "策略", "options": ["balanced", "fast"] } },
    "res": { "type": "Metric", "props": { "label": "推演结果", "value": "{{round(est, 1)}}x", "tone": "success" } },
    "next": { "type": "ActionChips", "props": { "items": [{ "label": "按当前参数展开细节", "prompt": "按 scale={{scale}}、mode={{mode}} 展开具体说明" }] } }
  }
}
```

### 范式 D：正文内联流式输出（零工具往返，边流边画）
直接在正文输出 ```` ```gen-ui ```` 代码块，支持单 JSON、组件数组或逐行 JSONL（不写 `root` 时多行顶层组件也会自动垂直堆叠）：
```gen-ui
{"title":"分步拆解"}
{"type":"Stepper","steps":[{"title":"第一步","description":"建立核心概念","status":"completed"},{"title":"第二步","description":"对照实际差异","status":"active"}]}
{"type":"Accordion","items":[{"title":"常见疑问 1","content":"展开查看详细解释"},{"title":"常见疑问 2","content":"补充边界条件与注意事项"}]}
```

---

## 四、结构化卡片与 React 沙箱

- `show_interactive_card`：快速呈现 `decision`（≥2 options）、`checklist`、`metrics` 或 `form`。
- `render_react_sandbox`：需要自由编排动画、物理/算法演示、交互画布或定制小工具时直接编写 `export default function App()`（支持 `react` / `react-dom/client` / `lucide-react`，使用 `var(--bg)`、`var(--fg)`、`var(--card)`、`var(--border)`、`var(--primary)` 适配宿主主题）。
