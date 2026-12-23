import {
  ACCENT_MAP,
  asArray,
  getDiagramSvgPalette,
  type AccentColor,
  type AxisConfig,
  type Milestone,
  type QuadrantItem,
} from "./editorial-diagram-theme";

// =============================================================================
// 4. Quadrant Matrix (四象限决策与技术选型矩阵)
// =============================================================================
export function QuadrantDiagramSvg({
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
  const xAxis = (data.xAxis as AxisConfig | undefined) ?? {
    label: "Effort",
    low: "Low Effort",
    high: "High Effort",
  };
  const yAxis = (data.yAxis as AxisConfig | undefined) ?? {
    label: "Impact",
    low: "Low Impact",
    high: "High Impact",
  };
  const items = asArray<QuadrantItem>(data.items);

  const width = 640;
  const height = 360;
  const midX = width / 2;
  const midY = height / 2;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full max-w-[640px] h-auto font-sans"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* 四象限底色分区 */}
      {/* Q1: 右上 (High X, High Y) */}
      <rect
        x={midX}
        y="20"
        width={midX - 20}
        height={midY - 20}
        fill={palette.containerFill}
      />
      {/* Q2: 左上 (Low X, High Y) -> 重点推荐聚焦象限 */}
      <rect
        x="20"
        y="20"
        width={midX - 20}
        height={midY - 20}
        fill={palette.highlightQuadFill}
      />
      {/* Q3: 左下 (Low X, Low Y) */}
      <rect
        x="20"
        y={midY}
        width={midX - 20}
        height={midY - 20}
        fill={palette.containerFillMuted}
      />
      {/* Q4: 右下 (High X, Low Y) */}
      <rect
        x={midX}
        y={midY}
        width={midX - 20}
        height={midY - 20}
        fill={palette.containerFill}
      />

      {/* 十字坐标轴 */}
      <line
        x1="20"
        y1={midY}
        x2={width - 20}
        y2={midY}
        stroke={palette.axisStroke}
        strokeWidth="1.5"
      />
      <line
        x1={midX}
        y1="20"
        x2={midX}
        y2={height - 20}
        stroke={palette.axisStroke}
        strokeWidth="1.5"
      />

      {/* 轴标签 */}
      <text
        x="30"
        y={midY - 6}
        fill={palette.subtextText}
        className="text-[10px] font-mono uppercase"
      >
        ← {xAxis.low || xAxis.left || "Low"}
      </text>
      <text
        x={width - 30}
        y={midY - 6}
        textAnchor="end"
        fill={palette.subtextText}
        className="text-[10px] font-mono uppercase"
      >
        {xAxis.high || xAxis.right || "High"} →
      </text>
      <text
        x={midX + 6}
        y="32"
        fill={palette.subtextText}
        className="text-[10px] font-mono uppercase"
      >
        ↑ {yAxis.high || yAxis.top || "High"}
      </text>
      <text
        x={midX + 6}
        y={height - 26}
        fill={palette.subtextText}
        className="text-[10px] font-mono uppercase"
      >
        ↓ {yAxis.low || yAxis.bottom || "Low"}
      </text>

      {/* 象限内卡片元素 */}
      {items.map((item, idx) => {
        // quadrant 1: top-right, 2: top-left (quick wins), 3: bottom-left, 4: bottom-right
        const namedQuadrant =
          typeof item.quadrant === "string"
            ? ({
                "top-right": 1,
                "top-left": 2,
                "bottom-left": 3,
                "bottom-right": 4,
              }[item.quadrant.trim().toLowerCase()] ?? Number(item.quadrant))
            : Number(item.quadrant);
        const q =
          Number.isFinite(namedQuadrant) && namedQuadrant >= 1 && namedQuadrant <= 4
            ? namedQuadrant
            : (item.x ?? 0) > 0.5
              ? (item.y ?? 0) > 0.5
                ? 1
                : 4
              : (item.y ?? 0) > 0.5
                ? 2
                : 3;
        const baseX = q === 1 || q === 4 ? midX + 30 : 40;
        const baseY = q === 1 || q === 2 ? 40 : midY + 20;
        const isHighlighted = Boolean(item.highlighted || q === 2);

        const cardX = baseX + (idx % 2) * 120;
        const cardY = baseY + Math.floor(idx / 2) * 50;

        return (
          <g key={idx} transform={`translate(${cardX}, ${cardY})`}>
            <rect
              x="0"
              y="0"
              width="110"
              height="38"
              rx="6"
              fill={isHighlighted ? palette.highlightFill : palette.cardBg}
              stroke={isHighlighted ? accentStyles.stroke : palette.cardBorderStrong}
              strokeWidth={isHighlighted ? 1.5 : 1}
            />
            <text
              x="8"
              y="18"
              fill={palette.titleText}
              className="text-[11px] font-semibold"
            >
              {item.label}
            </text>
            <text
              x="8"
              y="30"
              fill={palette.subtextText}
              className="text-[9px] font-mono"
            >
              {item.subtext || (isHighlighted ? "推荐重点" : "")}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// =============================================================================
// 5. Timeline & Milestones (演进里程碑)
// =============================================================================
export function TimelineDiagramSvg({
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
  const milestones = asArray<Milestone>(data.milestones);

  const width = 640;
  const count = Math.max(milestones.length, 2);
  const stepWidth = (width - 80) / count;
  const height = 240;

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="w-full max-w-[640px] h-auto font-sans"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* 水平时间线轴 */}
      <line
        x1="40"
        y1="90"
        x2={width - 40}
        y2="90"
        stroke={palette.axisStroke}
        strokeWidth="2"
      />

      {milestones.map((m, idx) => {
        const x = 40 + idx * stepWidth + stepWidth / 2;
        const isCompleted = m.status === "completed" || m.status === "done";
        const isCurrent =
          m.status === "in_progress" ||
          m.status === "current" ||
          m.status === "active" ||
          m.highlighted;

        return (
          <g key={idx}>
            {/* 节点圆点 */}
            <circle
              cx={x}
              cy="90"
              r={isCurrent ? "7" : "5"}
              fill={
                isCurrent
                  ? accentStyles.fill
                  : isCompleted
                    ? palette.arrowNeutral
                    : palette.dotPending
              }
              stroke={isCurrent ? palette.dotCurrentStroke : undefined}
              strokeWidth={isCurrent ? 2 : 0}
            />

            {/* 上方阶段 / 日期 */}
            <text
              x={x}
              y="70"
              textAnchor="middle"
              fill={isCurrent ? accentStyles.stroke : palette.subtextText}
              className={`text-[10px] font-mono ${isCurrent ? "font-semibold" : ""}`}
            >
              {m.date || m.period || m.phase || `P${idx + 1}`}
            </text>

            {/* 下方里程碑标题与描述 */}
            <rect
              x={x - stepWidth / 2 + 8}
              y="112"
              width={stepWidth - 16}
              height="80"
              rx="6"
              fill={isCurrent ? palette.highlightFill : palette.cardBg}
              stroke={isCurrent ? accentStyles.stroke : palette.cardBorderStrong}
              strokeWidth={isCurrent ? 1.5 : 1}
            />
            <text
              x={x}
              y="132"
              textAnchor="middle"
              fill={palette.titleText}
              className="text-[12px] font-semibold"
            >
              {m.title}
            </text>
            <text
              x={x}
              y="150"
              textAnchor="middle"
              fill={palette.subtextText}
              className="text-[10px] font-mono"
            >
              {m.description || m.status || ""}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
