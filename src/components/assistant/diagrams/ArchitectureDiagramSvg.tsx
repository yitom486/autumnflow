import { branchControls, type DiagramFolding } from "../InteractiveDiagram";
import {
  ACCENT_MAP,
  asArray,
  getDiagramSvgPalette,
  type AccentColor,
  type ArchitectureConnection,
  type ArchitectureLayer,
  type ArchitectureNode,
} from "./editorial-diagram-theme";

// =============================================================================
// 1. Architecture Diagram (分层系统架构与容器拓扑)
// =============================================================================
export function ArchitectureDiagramSvg({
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
  const layers = asArray<ArchitectureLayer>(data.layers);
  const connections = asArray<ArchitectureConnection>(data.connections);

  const layerHeight = 94;
  const gap = 34;
  const topPad = 24;
  const layerX = 30;
  const layerWidth = 580;
  const layerCenterX = layerX + layerWidth / 2; // 严格居中于 320

  type Endpoint = {
    type: "node" | "layer";
    layerIdx: number;
    nodeIdx?: number;
    centerX: number;
    topY: number;
    bottomY: number;
    leftX: number;
    rightX: number;
    layerTopY: number;
    layerBottomY: number;
    name: string;
  };
  const endpointMap = new Map<string, Endpoint>();

  // 计算节点卡片的对称几何排布，杜绝不对称左偏，并在2节点时严格开辟中央走廊
  const getNodeGeometry = (count: number, index: number) => {
    if (count <= 1) {
      const w = 320;
      const x = layerCenterX - w / 2; // 160
      return { x, width: w, centerX: layerCenterX };
    }
    if (count === 2) {
      // 严格在中心保留 60px 的中央直行通道 [290, 350]，中轴垂线 x=320 拥有左右各 30px 的安全净空
      const cardWidth = 244;
      if (index === 0) {
        return { x: 46, width: cardWidth, centerX: 46 + cardWidth / 2 }; // [46, 290], center = 168
      } else {
        return { x: 350, width: cardWidth, centerX: 350 + cardWidth / 2 }; // [350, 594], center = 472
      }
    }
    if (count === 3) {
      // 3个节点：中央节点严格居中于 320，两侧节点对称
      const cardWidth = 172;
      const cardGap = 16;
      const x = 46 + index * (cardWidth + cardGap);
      return { x, width: cardWidth, centerX: x + cardWidth / 2 };
    }
    // 4个及以上节点：等宽对称排布
    const cardGap = 12;
    const cardWidth = Math.max(
      Math.floor((548 - (count - 1) * cardGap) / count),
      110
    );
    const x = 46 + index * (cardWidth + cardGap);
    return { x, width: cardWidth, centerX: x + cardWidth / 2 };
  };

  // 1. 预先构建所有分层与节点的几何坐标索引
  layers.forEach((layer, layerIdx) => {
    const ly = topPad + layerIdx * (layerHeight + gap);
    const lEndpoint: Endpoint = {
      type: "layer",
      layerIdx,
      centerX: layerCenterX,
      topY: ly,
      bottomY: ly + layerHeight,
      leftX: layerX,
      rightX: layerX + layerWidth,
      layerTopY: ly,
      layerBottomY: ly + layerHeight,
      name: String(layer.title || layer.name || layer.id || `Layer ${layerIdx + 1}`),
    };
    if (layer.id) endpointMap.set(String(layer.id).trim().toLowerCase(), lEndpoint);
    if (layer.title) endpointMap.set(String(layer.title).trim().toLowerCase(), lEndpoint);
    if (layer.name) endpointMap.set(String(layer.name).trim().toLowerCase(), lEndpoint);
    endpointMap.set(`layer-${layerIdx}`, lEndpoint);

    const nodes = asArray<ArchitectureNode>(layer.nodes);
    nodes.forEach((node, nodeIdx) => {
      const geo = getNodeGeometry(nodes.length, nodeIdx);
      const ny = ly + 28;
      const nEndpoint: Endpoint = {
        type: "node",
        layerIdx,
        nodeIdx,
        centerX: geo.centerX,
        topY: ny,
        bottomY: ny + 50,
        leftX: geo.x,
        rightX: geo.x + geo.width,
        layerTopY: ly,
        layerBottomY: ly + layerHeight,
        name: String(node.label || node.title || node.id || `Node ${nodeIdx + 1}`),
      };
      if (node.id) endpointMap.set(String(node.id).trim().toLowerCase(), nEndpoint);
      if (node.label) endpointMap.set(String(node.label).trim().toLowerCase(), nEndpoint);
      if (node.title) endpointMap.set(String(node.title).trim().toLowerCase(), nEndpoint);
      endpointMap.set(`node-${layerIdx}-${nodeIdx}`, nEndpoint);
    });
  });

  // 端点智能模糊匹配（Token & Substring Match），兼容自然语言/局部标题连线
  const resolveEndpoint = (rawKey: unknown): Endpoint | undefined => {
    if (rawKey === undefined || rawKey === null) return undefined;
    const key = String(rawKey).trim().toLowerCase();
    if (!key) return undefined;

    if (endpointMap.has(key)) return endpointMap.get(key);

    const cleanKey = key.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, "");
    if (cleanKey && endpointMap.has(cleanKey)) return endpointMap.get(cleanKey);

    for (const [mapKey, ep] of endpointMap.entries()) {
      if (mapKey.length >= 2 && (mapKey.includes(key) || key.includes(mapKey))) {
        return ep;
      }
    }

    for (let lIdx = 0; lIdx < layers.length; lIdx++) {
      const l = layers[lIdx];
      const lTitle = String(l.title || l.name || l.id || "").toLowerCase();
      if (lTitle && (lTitle.includes(key) || key.includes(lTitle))) {
        return endpointMap.get(`layer-${lIdx}`);
      }
      const nodes = Array.isArray(l.nodes) ? l.nodes : [];
      for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
        const n = nodes[nIdx];
        const nLabel = String(n.label || n.title || n.id || "").toLowerCase();
        if (nLabel && (nLabel.includes(key) || key.includes(nLabel))) {
          return endpointMap.get(`node-${lIdx}-${nIdx}`);
        }
      }
    }
    return undefined;
  };

  // 2. 解析与分类所有有效连线
  const parsedConnections = connections
    .map((conn, idx) => {
      const fromEp = resolveEndpoint(conn.from);
      const toEp = resolveEndpoint(conn.to);
      return { conn, idx, fromEp, toEp };
    })
    .filter(
      (
        item
      ): item is {
        conn: ArchitectureConnection;
        idx: number;
        fromEp: Endpoint;
        toEp: Endpoint;
      } => Boolean(item.fromEp && item.toEp)
    );

  const crossLayerConnections = parsedConnections.filter(
    (item) => Math.abs(item.toEp.layerIdx - item.fromEp.layerIdx) > 1
  );

  const hasCrossConnections = crossLayerConnections.length > 0;
  const bypassRailWidth = hasCrossConnections
    ? Math.min(crossLayerConnections.length * 36 + 60, 140)
    : 0;
  const width = 640 + bypassRailWidth;
  const totalHeight = Math.max(
    layers.length * (layerHeight + gap) + topPad + 30,
    280
  );

  // 统计相邻层对之间的层级间连线数，杜绝连线堆叠
  const adjacentTierCounts = new Map<string, number>();
  const adjacentTierIndices = new Map<number, number>();

  parsedConnections.forEach((item) => {
    if (
      Math.abs(item.toEp.layerIdx - item.fromEp.layerIdx) === 1 &&
      item.fromEp.type === "layer" &&
      item.toEp.type === "layer"
    ) {
      const key = `${Math.min(item.fromEp.layerIdx, item.toEp.layerIdx)}->${Math.max(
        item.fromEp.layerIdx,
        item.toEp.layerIdx
      )}`;
      const currentCount = adjacentTierCounts.get(key) || 0;
      adjacentTierIndices.set(item.idx, currentCount);
      adjacentTierCounts.set(key, currentCount + 1);
    }
  });

  return (
    <svg
      viewBox={`0 0 ${width} ${totalHeight}`}
      style={{ maxWidth: `${width}px` }}
      className="w-full h-auto font-sans"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <marker
          id={`arrow-${accent}`}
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
          id="arrow-neutral"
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

      {/* 渲染各层容器底框与内部节点卡片 */}
      {layers.map((layer, layerIdx) => {
        const y = topPad + layerIdx * (layerHeight + gap);
        const nodes = asArray<ArchitectureNode>(layer.nodes);

        return (
          <g key={layer.id || layerIdx} transform={`translate(0, ${y})`}>
            {/* 分层容器底框 */}
            <rect
              x={layerX}
              y="0"
              width={layerWidth}
              height={layerHeight}
              rx="10"
              fill={palette.containerFill}
              stroke={palette.containerStroke}
              strokeDasharray="4 4"
              strokeWidth="1"
            />
            {/* 层级名称 */}
            <text
              x={layerX + 14}
              y="20"
              fill={palette.layerLabelText}
              className="text-[11px] font-mono font-semibold uppercase tracking-wider select-none"
            >
              {layer.title || layer.name || `Layer ${layerIdx + 1}`}
            </text>

            {/* 容器内的节点卡片 */}
            {nodes.length > 0 && (
              <g {...branchControls(`layer:${layerIdx}`, String(layer.title || layer.name || `Layer ${layerIdx + 1}`), folding)}>
                <rect x="490" y="3" width="110" height="24" rx="5" fill={palette.cardBg} stroke={accentStyles.stroke} />
                <text x="545" y="19" textAnchor="middle" fontSize="11" fill={palette.titleText}>
                  {folding.collapsed.has(`layer:${layerIdx}`) ? `＋ 展开 ${nodes.length} 个节点` : "− 折叠节点"}
                </text>
              </g>
            )}
            {!folding.collapsed.has(`layer:${layerIdx}`) && nodes.map((node, nodeIdx) => {
              const geo = getNodeGeometry(nodes.length, nodeIdx);
              const ny = 28;
              const isHighlighted = Boolean(node.highlighted || node.focus);

              return (
                <g key={node.id || nodeIdx} transform={`translate(${geo.x}, ${ny})`}>
                  <rect
                    x="0"
                    y="0"
                    width={geo.width}
                    height="50"
                    rx="7"
                    fill={palette.cardBg}
                    stroke={isHighlighted ? accentStyles.stroke : palette.cardBorder}
                    strokeWidth={isHighlighted ? 1.5 : 1}
                  />
                  {/* 使用 foreignObject 承载自适应排版，带 ellipsis 截断与悬停气泡 */}
                  <foreignObject x="0" y="0" width={geo.width} height="50">
                    <div
                      className="w-full h-full px-3 py-1 flex flex-col justify-center select-none overflow-hidden"
                      title={`${node.label || node.title || ""}${node.subtext ? ` — ${node.subtext}` : ""}`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="text-[12px] font-semibold truncate leading-snug"
                          style={{ color: palette.nodeTitleText }}
                        >
                          {node.label || node.title}
                        </span>
                        {isHighlighted && (
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: accentStyles.fill }}
                          />
                        )}
                      </div>
                      {(node.subtext || node.type || node.badge) && (
                        <div
                          className="text-[10px] font-mono truncate leading-snug mt-0.5"
                          style={{ color: palette.subtextText }}
                        >
                          {node.subtext || node.type || node.badge}
                        </div>
                      )}
                    </div>
                  </foreignObject>
                </g>
              );
            })}
          </g>
        );
      })}

      {/* 精准层间 / 节点间连接线：支持居中对齐中轴、外侧旁路防穿透轨道以及标签气泡衬底 */}
      {parsedConnections.map(({ conn, idx, fromEp, toEp }) => {
        if (
          (fromEp.type === "node" && folding.collapsed.has(`layer:${fromEp.layerIdx}`)) ||
          (toEp.type === "node" && folding.collapsed.has(`layer:${toEp.layerIdx}`))
        ) {
          return null;
        }
        const isSameLayer = fromEp.layerIdx === toEp.layerIdx;
        const isCrossLayer = Math.abs(toEp.layerIdx - fromEp.layerIdx) > 1;
        const isDownward = toEp.layerIdx >= fromEp.layerIdx;

        let pathD = "";
        let midX = 0;
        let midY = 0;

        if (isSameLayer) {
          if (fromEp.type === "node" && toEp.type === "node") {
            const isLeftToRight = fromEp.centerX < toEp.centerX;
            const startX = isLeftToRight ? fromEp.rightX : fromEp.leftX;
            const endX = isLeftToRight ? toEp.leftX : toEp.rightX;
            const y = (fromEp.topY + fromEp.bottomY) / 2;
            pathD = `M ${startX} ${y} L ${endX} ${y}`;
            midX = (startX + endX) / 2;
            midY = y;
          } else {
            return null;
          }
        } else if (isCrossLayer) {
          // 跨层连线：沿外侧专用旁路轨道（Bypass Rail）平滑引出与接入，绝不穿透中间层！
          const crossIdx = crossLayerConnections.findIndex((c) => c.idx === idx);
          const bypassRailX = layerX + layerWidth + 24 + crossIdx * 36;
          const startX = layerX + layerWidth;
          const startY = isDownward
            ? fromEp.layerBottomY - 18
            : fromEp.layerTopY + 18;
          const endX = layerX + layerWidth;
          const endY = isDownward
            ? toEp.layerTopY + 18
            : toEp.layerBottomY - 18;

          pathD = `M ${startX} ${startY} C ${startX + 20} ${startY}, ${bypassRailX} ${
            startY + (isDownward ? 14 : -14)
          }, ${bypassRailX} ${startY + (isDownward ? 26 : -26)} L ${bypassRailX} ${
            endY - (isDownward ? 26 : -26)
          } C ${bypassRailX} ${endY - (isDownward ? 14 : -14)}, ${endX + 20} ${endY}, ${endX} ${endY}`;

          midX = bypassRailX;
          midY = (startY + endY) / 2;
        } else {
          // 相邻层连线：严格使用中央通廊与层间 gap 渲染
          if (fromEp.type === "layer" && toEp.type === "layer") {
            const key = `${Math.min(fromEp.layerIdx, toEp.layerIdx)}->${Math.max(
              fromEp.layerIdx,
              toEp.layerIdx
            )}`;
            const count = adjacentTierCounts.get(key) || 1;
            const localIdx = adjacentTierIndices.get(idx) || 0;
            const offset = count > 1 ? (localIdx - (count - 1) / 2) * 56 : 0;

            const startX = layerCenterX + offset;
            const endX = layerCenterX + offset;
            const startY = isDownward ? fromEp.layerBottomY : fromEp.layerTopY;
            const endY = isDownward ? toEp.layerTopY : toEp.layerBottomY;

            pathD = `M ${startX} ${startY} L ${endX} ${endY}`;
            midX = startX;
            midY = (startY + endY) / 2;
          } else {
            const startX = fromEp.centerX;
            const startY = isDownward ? fromEp.bottomY : fromEp.topY;
            const endX = toEp.centerX;
            const endY = isDownward ? toEp.topY : toEp.bottomY;

            midX = (startX + endX) / 2;
            midY = isDownward
              ? (fromEp.layerBottomY + toEp.layerTopY) / 2
              : (fromEp.layerTopY + toEp.layerBottomY) / 2;

            const isStraight = Math.abs(startX - endX) < 4;
            pathD = isStraight
              ? `M ${startX} ${startY} L ${endX} ${endY}`
              : `M ${startX} ${startY} C ${startX} ${midY}, ${endX} ${midY}, ${endX} ${endY}`;
          }
        }

        const isHighlighted = Boolean(conn.highlighted);
        const strokeColor = isHighlighted ? accentStyles.stroke : palette.arrowNeutral;
        const labelText = typeof conn.label === "string" ? conn.label.trim() : "";
        const labelWidth = labelText ? Math.max(labelText.length * 11 + 16, 28) : 0;

        return (
          <g key={idx}>
            <path
              d={pathD}
              fill="none"
              stroke={strokeColor}
              strokeWidth={isHighlighted ? 1.5 : 1}
              strokeDasharray={conn.dashed ? "3 3" : undefined}
              markerEnd={
                isHighlighted ? `url(#arrow-${accent})` : "url(#arrow-neutral)"
              }
            />
            {labelText && (
              <g transform={`translate(${midX}, ${midY})`}>
                <rect
                  x={-labelWidth / 2}
                  y={-9}
                  width={labelWidth}
                  height={18}
                  rx="4"
                  fill={palette.badgeBg}
                  stroke={isHighlighted ? accentStyles.stroke : palette.badgeBorder}
                  strokeWidth="0.8"
                />
                <text
                  x="0"
                  y="3.5"
                  textAnchor="middle"
                  fill={isHighlighted ? accentStyles.stroke : palette.badgeText}
                  className="text-[10px] font-mono select-none"
                >
                  {labelText}
                </text>
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
}
