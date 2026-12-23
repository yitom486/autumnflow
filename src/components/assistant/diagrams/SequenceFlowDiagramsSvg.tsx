import { useMemo } from "react";
import { branchControls, visibleFlowNodes, type DiagramFolding } from "../InteractiveDiagram";
import {
  ACCENT_MAP,
  asArray,
  getDiagramSvgPalette,
  type AccentColor,
  type FlowConnection,
  type FlowStep,
  type SequenceMessage,
  type SequenceParticipant,
} from "./editorial-diagram-theme";

// =============================================================================
// 2. Sequence Diagram (交互时序图)
// =============================================================================
export function SequenceDiagramSvg({
  data,
  accent,
  isDark = true,
}: {
  data: Record<string, unknown>;
  accent: AccentColor;
  isDark?: boolean;
}) {
  const accentStyles = ACCENT_MAP[accent] || ACCENT_MAP.emerald;
  const palette = getDiagramSvgPalette(isDark);
  const messages = asArray<SequenceMessage>(
    Array.isArray(data.messages) ? data.messages : data.steps
  );

  const participants = useMemo<SequenceParticipant[]>(() => {
    if (Array.isArray(data.participants) && data.participants.length > 0) {
      return asArray<SequenceParticipant>(data.participants);
    }
    const set = new Set<string>();
    for (const m of messages) {
      const src = m.from ?? m.source ?? m.fromParticipant;
      const tgt = m.to ?? m.target ?? m.toParticipant;
      if (src) set.add(String(src));
      if (tgt) set.add(String(tgt));
    }
    if (set.size > 0) {
      return Array.from(set).map((name) => ({ id: name, label: name }));
    }
    return [
      { id: "Client", label: "Client" },
      { id: "Server", label: "Server" },
    ];
  }, [data.participants, messages]);

  const pCount = Math.max(participants.length, 2);
  // 根据参与者名称长度自适应列宽与卡片宽度，避免固定 120px 导致较长角色文本溢出
  const maxLabelLen = Math.max(
    ...participants.map((p) => String(p.label || p.name || p.id || "").length),
    6
  );
  const neededBoxWidth = Math.max(maxLabelLen * 8.5 + 24, 110);
  const colWidth = Math.max(neededBoxWidth + 24, 160);
  const width = Math.max(pCount * colWidth + 80, 640);
  const rowHeight = 44;
  const headerHeight = 46;
  const totalHeight = headerHeight + Math.max(messages.length, 1) * rowHeight + 40;

  const getColX = (idOrIndex: string | number) => {
    let idx = typeof idOrIndex === "number" ? idOrIndex : -1;
    if (idx === -1) {
      const str = String(idOrIndex || "").trim().toLowerCase();
      idx = participants.findIndex(
        (p) =>
          p.id === idOrIndex ||
          p.name === idOrIndex ||
          p.label === idOrIndex ||
          String(p.id || "").toLowerCase() === str ||
          String(p.label || "").toLowerCase() === str ||
          String(p.name || "").toLowerCase() === str
      );
    }
    if (idx === -1) idx = 0;
    return 40 + idx * colWidth + colWidth / 2;
  };

  return (
    <svg
      viewBox={`0 0 ${width} ${totalHeight}`}
      style={{ maxWidth: `${width}px` }}
      className="w-full h-auto font-sans"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <marker
          id={`seq-arrow-${accent}`}
          viewBox="0 0 10 10"
          refX="6"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 8 5 L 0 9 z" fill={accentStyles.fill} />
        </marker>
        <marker
          id="seq-arrow-default"
          viewBox="0 0 10 10"
          refX="6"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 8 5 L 0 9 z" fill={palette.arrowNeutral} />
        </marker>
      </defs>

      {/* 参与者顶栏及垂直虚线生命线 */}
      {participants.map((p, idx) => {
        const x = getColX(idx);
        const labelStr = String(p.label || p.name || `Actor ${idx + 1}`);
        const itemBoxWidth = Math.min(colWidth - 16, Math.max(labelStr.length * 8.5 + 24, 100));

        return (
          <g key={p.id || idx}>
            {/* 垂直生命线 */}
            <line
              x1={x}
              y1={headerHeight}
              x2={x}
              y2={totalHeight - 20}
              stroke={palette.axisStroke}
              strokeDasharray="4 4"
              strokeWidth="1"
            />
            {/* 顶栏卡片 */}
            <rect
              x={x - itemBoxWidth / 2}
              y="8"
              width={itemBoxWidth}
              height="30"
              rx="6"
              fill={palette.cardBg}
              stroke={palette.cardBorderStrong}
              strokeWidth="1"
            />
            <text
              x={x}
              y="27"
              textAnchor="middle"
              fill={palette.titleText}
              className="text-[12px] font-semibold select-none"
            >
              {labelStr}
            </text>
          </g>
        );
      })}

      {/* 时序交互消息箭头 */}
      {messages.map((m, mIdx) => {
        const y = headerHeight + (mIdx + 1) * rowHeight - 8;
        const fromId = m.from ?? m.source ?? m.fromParticipant ?? 0;
        const toId = m.to ?? m.target ?? m.toParticipant ?? Math.min(1, participants.length - 1);
        const x1 = getColX(fromId);
        const x2 = getColX(toId);
        const isSelf = Math.abs(x1 - x2) < 4;
        const isReply = m.type === "reply" || m.dashed;
        const isHighlighted = Boolean(m.highlighted);

        return (
          <g key={mIdx}>
            {isSelf ? (
              <path
                d={`M ${x1} ${y - 6} C ${x1 + 40} ${y - 12}, ${x1 + 40} ${y + 12}, ${x1 + 4} ${y + 6}`}
                fill="none"
                stroke={isHighlighted ? accentStyles.stroke : palette.arrowNeutral}
                strokeWidth={isHighlighted ? 1.5 : 1}
                markerEnd={
                  isHighlighted
                    ? `url(#seq-arrow-${accent})`
                    : "url(#seq-arrow-default)"
                }
              />
            ) : (
              <line
                x1={x1}
                y1={y}
                x2={x2}
                y2={y}
                stroke={isHighlighted ? accentStyles.stroke : palette.arrowNeutral}
                strokeWidth={isHighlighted ? 1.5 : 1}
                strokeDasharray={isReply ? "3 3" : undefined}
                markerEnd={
                  isHighlighted
                    ? `url(#seq-arrow-${accent})`
                    : "url(#seq-arrow-default)"
                }
              />
            )}
            {/* 消息文字说明 */}
            <text
              x={(x1 + x2) / 2 + (isSelf ? 28 : 0)}
              y={y - 6}
              textAnchor="middle"
              fill={isHighlighted ? accentStyles.stroke : palette.messageText}
              className={`text-[11px] font-mono ${isHighlighted ? "font-semibold" : ""}`}
            >
              {m.label || m.text || m.name || m.title || `Step ${mIdx + 1}`}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// =============================================================================
// 3. Flowchart & State Machine (流程与状态机)
// =============================================================================
export function FlowchartDiagramSvg({
  data,
  accent,
  isDark = true,
  folding,
}: {
  data: Record<string, unknown>;
  accent: AccentColor;
  isDark?: boolean;
  folding: DiagramFolding;
}) {
  const accentStyles = ACCENT_MAP[accent] || ACCENT_MAP.emerald;
  const palette = getDiagramSvgPalette(isDark);
  const steps = asArray<FlowStep>(
    Array.isArray(data.steps) ? data.steps : data.nodes
  );
  const rawConns = asArray<FlowConnection>(
    Array.isArray(data.connections) ? data.connections : data.edges
  );

  const connections = useMemo<FlowConnection[]>(() => {
    if (rawConns.length > 0) return rawConns;
    if (steps.length > 1) {
      return steps.slice(0, -1).map((s, i) => ({
        from: s.id ?? i,
        to: steps[i + 1].id ?? i + 1,
      }));
    }
    return [];
  }, [rawConns, steps]);

  const indexOf = (id: unknown) => steps.findIndex((step, i) => step.id === id || i === id);
  const edges: Array<[number, number]> = connections
    .map(
      (conn) =>
        [indexOf(conn.from ?? conn.source), indexOf(conn.to ?? conn.target)] as [
          number,
          number,
        ]
    )
    .filter(([from, to]) => from >= 0 && to >= 0);
  const visible = visibleFlowNodes(steps.length, edges, folding.collapsed);

  const width = 640;
  const cardWidth = 140;
  const cardHeight = 56;
  const cols = Math.min(Math.max(steps.length, 1), 3);
  const rows = Math.max(Math.ceil(steps.length / 3), 1);
  const totalHeight = Math.max(rows * 110 + 40, 240);

  const getStepCoord = (idx: number) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    const colGap = (width - 60 - cols * cardWidth) / (cols > 1 ? cols - 1 : 1);
    const x = 30 + col * (cardWidth + colGap);
    const y = 30 + row * 110;
    return { x, y };
  };

  return (
    <svg
      viewBox={`0 0 ${width} ${totalHeight}`}
      className="w-full max-w-[640px] h-auto font-sans"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <marker
          id={`flow-arrow-${accent}`}
          viewBox="0 0 10 10"
          refX="6"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 1 L 8 5 L 0 9 z" fill={accentStyles.fill} />
        </marker>
      </defs>

      {/* 渲染步骤连线 */}
      {connections.map((conn, idx) => {
        const fromId = conn.from ?? conn.source;
        const toId = conn.to ?? conn.target;
        const fromIdx = steps.findIndex((s, i) => s.id === fromId || i === fromId);
        const toIdx = steps.findIndex((s, i) => s.id === toId || i === toId);
        if (!visible.has(fromIdx) || !visible.has(toIdx) || folding.collapsed.has(`step:${fromIdx}`)) {
          return null;
        }
        if (fromIdx >= 0 && toIdx >= 0) {
          const s1 = getStepCoord(fromIdx);
          const s2 = getStepCoord(toIdx);
          const x1 = s1.x + cardWidth / 2;
          const y1 = s1.y + cardHeight / 2;
          const x2 = s2.x + cardWidth / 2;
          const y2 = s2.y + cardHeight / 2;

          const mx = (x1 + x2) / 2;
          const my = (y1 + y2) / 2;

          return (
            <g key={idx}>
              <line
                data-flow-edge={`${fromIdx}:${toIdx}`}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke={palette.arrowNeutral}
                strokeWidth="1"
                markerEnd={`url(#flow-arrow-${accent})`}
              />
              {conn.label && (
                <text
                  x={mx}
                  y={my - 5}
                  textAnchor="middle"
                  fill="currentColor"
                  className="text-[10px] font-mono text-muted-foreground"
                >
                  {conn.label}
                </text>
              )}
            </g>
          );
        }
        return null;
      })}

      {/* 渲染各步骤卡片 */}
      {steps.map((step, idx) => {
        if (!visible.has(idx)) return null;
        const { x, y } = getStepCoord(idx);
        const isCurrent = Boolean(
          step.isCurrent ||
            step.active ||
            step.highlighted ||
            step.status === "active" ||
            step.status === "in_progress"
        );

        return (
          <g
            key={step.id || idx}
            transform={`translate(${x}, ${y})`}
            data-flow-node={String(step.id ?? idx)}
            {...(edges.some(([from]) => from === idx)
              ? branchControls(`step:${idx}`, String(step.label || step.name || `Step ${idx + 1}`), folding)
              : {})}
          >
            <rect
              x="0"
              y="0"
              width={cardWidth}
              height={cardHeight}
              rx="8"
              fill={isCurrent ? palette.highlightFill : palette.cardBg}
              stroke={isCurrent ? accentStyles.stroke : palette.cardBorderStrong}
              strokeWidth={isCurrent ? 1.5 : 1}
            />
            <text
              x="12"
              y="22"
              fill={palette.titleText}
              className="text-[12px] font-semibold"
            >
              {step.label || step.name || `Step ${idx + 1}`}
            </text>
            <text
              x="12"
              y="40"
              fill={palette.subtextText}
              className="text-[10px] font-mono truncate"
            >
              {step.description || step.status || ""}
            </text>
            {isCurrent && (
              <circle
                cx={cardWidth - 12}
                cy="12"
                r="3.5"
                fill={accentStyles.fill}
              />
            )}
            {edges.some(([from]) => from === idx) && (
              <text aria-hidden="true" x={cardWidth - 13} y="45" fill={accentStyles.fill} fontSize="16">
                {folding.collapsed.has(`step:${idx}`) ? "+" : "−"}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
