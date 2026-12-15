---
name: diagram-design
title: 出版级矢量图表设计与生成规范 (Editorial Diagram Design)
description: 指导智能体在呈现系统架构、调用时序、业务状态机、技术选型四象限与里程碑时，调用 studio-ui 的 render_editorial_diagram 工具生成出版级高质量矢量图表。
---

# 出版级矢量图表设计指南 (Editorial Diagram Design)

## 核心设计哲学
1. **单一聚焦色 (1-Accent Principle)**:
   - 避免繁杂彩虹配色；图表自动适配宿主黑曜石深色或纸面浅色主题。
   - 仅用单一强调色（`emerald` / `blue` / `indigo` / `violet` / `amber` / `rose` / `cyan`）高亮核心路径、当前步骤或焦点节点。
2. **工具选型边界**:
   - **6 类结构化图表优先调用 `render_editorial_diagram`**：`flowchart`（流程图/状态机）、`architecture`（分层架构）、`sequence`（交互时序）、`quadrant`（四象限决策）、`timeline`（里程碑）、`mindmap`（可折叠思维导图）——自带缩放、节点/分支折叠、深浅色切换与 SVG 导出。
   - 仅当需要 ER 图、类图、甘特图等上述 6 类未覆盖的语法时，再使用标准 Mermaid（或 GenUI `Diagram` 组件）。

## 图表原型与调用数据结构

### 1. 架构拓扑图 (architecture)
- **适用场景**: 微服务调用拓扑、分层系统架构、云原生容器分布（支持按层点击折叠内部节点）。
- **调用示例**:
```json
{
  "title": "系统分层架构拓扑",
  "diagramType": "architecture",
  "accent": "emerald",
  "data": {
    "layers": [
      {
        "id": "gateway",
        "title": "接入网关层",
        "nodes": [
          { "id": "traefik", "label": "API Gateway", "subtext": "Port 443", "highlighted": true },
          { "id": "auth", "label": "Auth Proxy", "subtext": "OAuth 2.0" }
        ]
      },
      {
        "id": "services",
        "title": "核心服务层",
        "nodes": [
          { "id": "user", "label": "User Service", "subtext": "Node.js" },
          { "id": "payment", "label": "Payment Service", "subtext": "Go" }
        ]
      }
    ],
    "connections": [
      { "from": "gateway", "to": "services", "label": "gRPC / mTLS" }
    ]
  }
}
```

### 2. 交互时序图 (sequence)
- **适用场景**: 鉴权认证握手、跨模块调用链路、异步事件通知。
- **调用示例**:
```json
{
  "title": "OAuth 2.0 PKCE 认证时序",
  "diagramType": "sequence",
  "accent": "blue",
  "data": {
    "participants": [
      { "id": "client", "label": "Client App" },
      { "id": "auth", "label": "Auth Server" },
      { "id": "api", "label": "Resource API" }
    ],
    "messages": [
      { "from": "client", "to": "auth", "label": "1. GET /authorize (code_challenge)", "highlighted": true },
      { "from": "auth", "to": "client", "label": "2. Redirect 302 with code", "dashed": true },
      { "from": "client", "to": "auth", "label": "3. POST /token (code_verifier)" },
      { "from": "auth", "to": "client", "label": "4. 200 OK (access_token + JWT)", "dashed": true }
    ]
  }
}
```

### 3. 流程与状态机 (flowchart)
- **适用场景**: 任务流水线、订单/审批状态机、分支与汇合决策流（点击含出边的节点可收起后续路径，其他分支可达的汇合节点保持显示）。
- **字段说明**: `steps`（也兼容 `nodes`）支持 `id` / `label` / `description?` / `status?: "completed"|"active"|"in_progress"|"pending"|"error"` / `isCurrent?` / `highlighted?`；`connections`（也兼容 `edges`）支持 `from` / `to` / `label?`（省略 `connections` 时默认按顺序串联）。
- **调用示例**:
```json
{
  "title": "构建与发布流水线状态流转",
  "diagramType": "flowchart",
  "accent": "indigo",
  "data": {
    "steps": [
      { "id": "lint", "label": "代码检查", "status": "completed" },
      { "id": "test", "label": "单元测试", "status": "completed" },
      { "id": "build", "label": "容器构建", "status": "active" },
      { "id": "deploy", "label": "金丝雀发布", "status": "pending" }
    ],
    "connections": [
      { "from": "lint", "to": "test", "label": "通过" },
      { "from": "test", "to": "build" },
      { "from": "build", "to": "deploy" }
    ]
  }
}
```

### 4. 四象限决策矩阵 (quadrant)
- **适用场景**: 技术选型评估 (ROI vs 复杂度)、功能优先级分配。
- **字段说明**: `xAxis: { low, high }`（兼容 `left`/`right`），`yAxis: { low, high }`（兼容 `bottom`/`top`），`items` 支持 `quadrant: 1|2|3|4`（1=右上、2=左上推荐、3=左下、4=右下；也兼容 `"top-right"`/`"top-left"`/`"bottom-left"`/`"bottom-right"` 或 `x`/`y` 坐标 `0..1`）。
- **调用示例**:
```json
{
  "title": "技术选型评估矩阵 (收益 vs 迁移成本)",
  "diagramType": "quadrant",
  "accent": "amber",
  "data": {
    "xAxis": { "low": "低迁移成本", "high": "高迁移成本" },
    "yAxis": { "low": "低业务收益", "high": "高业务收益" },
    "items": [
      { "label": "Vite 迁移", "quadrant": 2, "highlighted": true },
      { "label": "微前端重构", "quadrant": 1 },
      { "label": "旧依赖升级", "quadrant": 3 }
    ]
  }
}
```

### 5. 演进里程碑时间线 (timeline)
- **适用场景**: 项目版本发布路线图、架构重构演进计划。
- **字段说明**: `milestones` 每项支持 `date`（也兼容 `period`/`phase`）、`title`、`description?`、`status?: "completed"|"active"|"in_progress"|"pending"`。
- **调用示例**:
```json
{
  "title": "AutumnFlow 演进里程碑",
  "diagramType": "timeline",
  "accent": "violet",
  "data": {
    "milestones": [
      { "date": "Phase 1", "title": "MCP 通信协议基础", "description": "统一 Streamable HTTP 端口", "status": "completed" },
      { "date": "Phase 2", "title": "出版级矢量图表", "description": "集成 diagram-design 矢量渲染器", "status": "completed" },
      { "date": "Phase 3", "title": "Studio Skills 按需检索", "description": "实现零环境污染跨 Agent 协议共享", "status": "active" }
    ]
  }
}
```

### 6. 交互式思维导图 (mindmap)
- **调用示例**: `diagramType` 为 `"mindmap"`，`data.root` 为递归树（支持 `description?` 与非空 `children` 点击折叠展开）：
```json
{
  "root": {
    "label": "项目规划",
    "children": [
      { "label": "界面层", "children": [{ "label": "表单交互" }] },
      { "label": "服务层" }
    ]
  }
}
```
时序、四象限和时间线保留其语义，不把顺序或坐标数据错误解释为树形父子关系。
