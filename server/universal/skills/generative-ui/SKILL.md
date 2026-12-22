---
name: generative-ui
title: 生成式富交互卡片、GenUI 视图与沙箱规范 (Generative UI Guidelines)
description: 指导智能体使用声明式 GenUI（present_gen_ui / patch_gen_ui / 内联 ```gen-ui）、结构化卡片、表单与预编译 React 沙箱呈现高密度交互界面。
---

# 生成式富交互卡片、GenUI 视图与沙箱规范 (Generative UI Guidelines)

## 工具选型优先级（何时用 / 何时不用）

- **何时直接用 Markdown**：普通代码解释、改动摘要、命令排障、简单列表与两三行表格——直接写简洁 Markdown，不要为了用卡片而用卡片。
- **何时用交互视图**：
  1. **流程图 / 架构图 / 时序图 / 四象限 / 里程碑 / 思维导图**：优先调用 `render_editorial_diagram`（详见 `diagram-design` 技能）。
  2. **声明式 GenUI（首选）**：`present_gen_ui` / `patch_gen_ui`，或在回复正文直接输出 ```` ```gen-ui ```` 代码块（零额外工具往返，边流边画）。适合参数滑块模拟器（0ms 本地 `computed`）、图表分析面板、多维对比矩阵、测验、可勾选排查树、追问胶囊、安全矢量图等。
  3. **固定结构化卡片**：`show_interactive_card`（`decision` / `checklist` / `metrics` / `form`）与 `prompt_form`。
  4. **高自由度前端原型（兜底）**：`render_react_sandbox`（服务端 `sucrase` 预编译 TSX，自动同步宿主 4 套主题变量，仅支持 `react` / `react-dom/client` / `lucide-react`）。

## 一、声明式 GenUI 契约

### 1. 扁平结构 `{ root, elements, state?, computed?, sharedScope? }`
- `root`: 根元素 ID（指向 `elements` 中的键）
- `elements`: 元素字典 `{ [id]: { type, props?, children?, visibleWhen? } }`
- `state`: 控件初始值字典（如 `{ concurrency: 4, cache: true }`）
- `computed`: 本地 **0ms** 衍生公式（如 `{ totalQps: "concurrency * (cache ? 120 : 40)" }`），支持算术/比较/三元/数组下标 `[v0, v1, ...][k]`、`Math.*` 及 `sum`/`avg`/`min`/`max`/`round`/`clamp`/`pct`/`count`/`has`/`if`/`at`/`pick`（查表优先用数组下标或 `pick(k, v0, v1, ...)`，不要手写几十层嵌套三元）
- `visibleWhen`: 本地条件显隐表达式（如 `"cache == true"`）
- 属性值支持 `{{expr}}` 插值（单独 `"{{totalQps}}"` 保留数值/数组原类型；混合文案 `"估算 {{round(totalQps, 1)}} req/s"` 拼接为字符串）
- `sharedScope`: 同条消息内声明相同 `sharedScope` 的多个 ```` ```gen-ui ```` 块自动共享实时状态

### 2. 支持的 34 种内置组件
- **布局**：`Stack`（`direction: "vertical"|"horizontal"`, `gap`）、`Grid`（`columns: 1..4`）、`Card`（`title`, `description`）、`Tabs`（`items: [{ id, label, content? }]` 或 `children`）、`Accordion`（`items: [{ title, content }]`）、`Stepper`（`steps: [{ title, description?, status? }]`）、`Separator`
- **展示**：`Text`（`content`, `variant: "title"|"subtitle"|"body"|"muted"|"code"`）、`Badge`（`text`, `tone: "default"|"success"|"warning"|"destructive"|"outline"`）、`Callout`（`title`, `content`, `tone: "info"|"success"|"warning"|"destructive"`）、`Progress`（`label`, `value`, `max?`）、`Metric`（`label`, `value`, `delta?`, `hint?`, `tone?`）、`KeyValue`（`items: [{ key, value }]`）、`FlipCard`（`front`, `back`）、`Math`（`formula`，自动 KaTeX 渲染）
- **数据与可视化**：`Compare`（`items: [{ title, subtitle?, badge?, pros?, cons?, metrics? }]`）、`Matrix`（`columns`, `rows`）、`Table`（`columns`, `rows`）、`Heatmap`（`title?`, `values` 2D 数组或一维数组+`columns`, `rowLabels?`, `colLabels?`, `scale?: "diverging"|"sequential"`, `min?`, `max?`, `precision?`, `caption?` — 数值矩阵/热力图首选，自动适配深浅主题）、`Chart`（`chartType: "bar"|"stackedBar"|"horizontalBar"|"donut"|"pie"|"line"|"area"`, `categories`, `series` 或 `data: [{ label, value }]`）、`Diagram`（`code` Mermaid）、`Timeline`（`items: [{ time?, title, description?, status? }]`）、`Tree`（`nodes: [{ label, detail?, children? }]`）、`CodeBlock`（`code`, `language?`）、`SvgVisual`（`svg`, `title?`, `caption?` — 仅白名单安全矢量标签，支持 `{{expr}}`，务必使用 `hsl(var(--card))` / `hsl(var(--foreground))` / `hsl(var(--primary))` 语义色而非硬编码浅色背景）
- **交互控件**：`Select`、`Segmented`、`Switch`、`Slider`（`id`, `label`, `min`, `max`, `step`）、`Input`、`Checklist`、`Quiz`（`question`, `options`, `answer`, `explanation?`）、`Button`（`label`, `action: "submit"|"reset"|"set"`, `payload?`）、`ActionChips`（`items: [{ label, prompt }]` 一键追问）

### 3. 调用示例（参数模拟器）
```json
{
  "title": "并发吞吐估算器",
  "chrome": "card",
  "spec": {
    "root": "main",
    "state": { "workers": 4, "useCache": true },
    "computed": { "qps": "workers * (useCache ? 180 : 60)" },
    "elements": {
      "main": { "type": "Stack", "props": { "gap": "md" }, "children": ["controls", "kpis", "chips"] },
      "controls": { "type": "Grid", "props": { "columns": 2 }, "children": ["s1", "sw1"] },
      "s1": { "type": "Slider", "props": { "id": "workers", "label": "Worker 数量", "min": 1, "max": 16, "step": 1 } },
      "sw1": { "type": "Switch", "props": { "id": "useCache", "label": "启用本地缓存" } },
      "kpis": { "type": "Grid", "props": { "columns": 2 }, "children": ["m1", "m2"] },
      "m1": { "type": "Metric", "props": { "label": "预估吞吐", "value": "{{qps}} req/s", "tone": "success" } },
      "m2": { "type": "Metric", "props": { "label": "缓存加速", "value": "{{useCache ? '3x' : '1x'}}" } },
      "chips": { "type": "ActionChips", "props": { "items": [{ "label": "按此配置生成压测脚本", "prompt": "请按 {{workers}} 个 Worker（缓存={{useCache}}）生成压测脚本" }] } }
    }
  }
}
```

### 4. 正文内联流式输出（零工具往返）
直接在正文输出 ```` ```gen-ui ```` 代码块，既可写完整 JSON，也可按行流式输出 JSONL（每行一个元素），客户端将边流边画：
```gen-ui
{"title":"状态概览","root":"r"}
{"id":"r","type":"Grid","props":{"columns":2},"children":["m1","m2"]}
{"id":"m1","type":"Metric","props":{"label":"构建耗时","value":"22.6s","tone":"success"}}
{"id":"m2","type":"Metric","props":{"label":"首包体积","value":"967 KB"}}
```

## 二、结构化卡片与 React 沙箱

- `show_interactive_card`: 快速决策（>=2 options）、核对清单、指标卡、轻量表单；严禁传空数据。
- `render_react_sandbox`: 仅当声明式 33 种组件无法满足定制交互动画或特殊画布时使用；必须 `export default function App()`，仅导入 `react` / `react-dom/client` / `lucide-react`，使用 CSS 变量 `var(--bg)`、`var(--fg)`、`var(--card)`、`var(--border)`、`var(--primary)` 适配深浅主题。
