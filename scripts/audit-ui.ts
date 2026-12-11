/**
 * Semantic UI token audit gate (`bun run audit:ui`).
 *
 * Enforces `.agents/rules/ui_design.md` rule II across `src/**\/*.tsx`:
 * - Forbids literal Tailwind palette classes (`-(slate|blue|emerald|...)-\d+`),
 *   literal `text/bg/border-(white|black)`, and raw `#hex` colors.
 * - Uses a strict ratchet baseline for documented technical exceptions (SVG/canvas
 *   diagrams, xterm ANSI palettes, sandboxed iframe shells, backdrop overlays) and
 *   remaining legacy files: new files and all core chat/shell files must have 0
 *   matches, and allowlisted files may never exceed their recorded count.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const UI_COLOR_RULE_RE =
  /-(?:slate|indigo|purple|pink|emerald|amber|rose|sky|violet|fuchsia|cyan|teal|lime|orange|red|green|yellow|zinc|neutral|stone|gray)-\d+|\b(?:text|bg|border)-(?:white|black)\b|#[0-9a-fA-F]{3,8}\b/g;

interface AuditBaselineEntry {
  readonly max: number;
  readonly reason: string;
}

const ALLOWLIST_BASELINE: Readonly<Record<string, AuditBaselineEntry>> = {
  // Technical exceptions: diagrams, terminal ANSI palette, sandbox shell, WCO/backdrop overlays
  "src/components/assistant/AcpMermaidDiagram.tsx": {
    max: 4,
    reason: "Mermaid diagram canvas styling",
  },
  "src/components/assistant/EditorialDiagramCard.tsx": {
    max: 121,
    reason: "Editorial SVG diagram color palette",
  },
  "src/components/assistant/InteractiveDiagram.tsx": {
    max: 7,
    reason: "Interactive SVG canvas diagram colors",
  },
  "src/components/assistant/ReactArtifactCard.tsx": {
    max: 13,
    reason: "Sandboxed iframe HTML fallback theme styles",
  },
  "src/components/magicui/code-comparison.tsx": {
    max: 2,
    reason: "Upstream Magic UI Shiki comparison wrapper",
  },
  "src/components/ui/dialog.tsx": {
    max: 1,
    reason: "Modal backdrop scrim overlay",
  },
  "src/components/universal/TerminalDrawer.tsx": {
    max: 20,
    reason: "xterm.js ANSI 16-color terminal palette",
  },
  "src/components/universal/TitleBar.tsx": {
    max: 3,
    reason: "Electron Window Controls Overlay symbol hex colors",
  },
  "src/components/workbench/CommandPalette.tsx": {
    max: 1,
    reason: "Command palette modal backdrop scrim",
  },
  "src/components/workbench/NotebookViewer.tsx": {
    max: 5,
    reason: "Jupyter notebook output/cell styling",
  },
  "src/components/workbench/SettingsModal.tsx": {
    max: 1,
    reason: "Settings modal backdrop scrim",
  },

  // Ratcheted legacy files (must strictly decrease over time, never increase)
  "src/components/assistant/GenerativeCards.tsx": { max: 1, reason: "legacy baseline" },
  "src/components/assistant/TurnDiffViewer.tsx": { max: 17, reason: "legacy diff colors" },
  "src/components/atoms/Button.tsx": { max: 2, reason: "legacy baseline" },
  "src/components/primitives/ApprovalCard.tsx": { max: 1, reason: "legacy baseline" },
  "src/components/primitives/FileDiff.tsx": { max: 23, reason: "legacy diff colors" },
  "src/components/primitives/ImageGeneration.tsx": { max: 2, reason: "legacy baseline" },
  "src/components/universal/DeepSeekCredentialsDialog.tsx": { max: 2, reason: "legacy baseline" },
  "src/components/universal/QuotaCard.tsx": { max: 27, reason: "legacy quota bar colors" },
  "src/components/universal/RemoteButton.tsx": { max: 8, reason: "legacy baseline" },
  "src/components/universal/WorkspacePickerModal.tsx": { max: 7, reason: "legacy baseline" },
  "src/components/workbench/FileTreePanel.tsx": { max: 7, reason: "legacy file icon colors" },
};

interface ViolationMatch {
  readonly line: number;
  readonly token: string;
}

function collectTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsxFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      out.push(fullPath);
    }
  }
  return out;
}

function scanFile(filePath: string): ViolationMatch[] {
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);
  const matches: ViolationMatch[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }
    UI_COLOR_RULE_RE.lastIndex = 0;
    let m: RegExpExecArray | null = UI_COLOR_RULE_RE.exec(rawLine);
    while (m !== null) {
      matches.push({ line: i + 1, token: m[0] });
      m = UI_COLOR_RULE_RE.exec(rawLine);
    }
  }
  return matches;
}

function main(): void {
  const rootDir = path.resolve(import.meta.dir, "..");
  const srcDir = path.join(rootDir, "src");
  const files = collectTsxFiles(srcDir).sort();

  const failures: string[] = [];
  const staleAllowlist: string[] = [];
  let totalChecked = 0;

  for (const absPath of files) {
    totalChecked += 1;
    const relPath = path.relative(rootDir, absPath).replace(/\\/g, "/");
    const matches = scanFile(absPath);
    const baseline = Object.prototype.hasOwnProperty.call(ALLOWLIST_BASELINE, relPath)
      ? ALLOWLIST_BASELINE[relPath]
      : undefined;
    const maxAllowed = baseline?.max ?? 0;

    if (matches.length > maxAllowed) {
      const sample = matches
        .slice(0, 5)
        .map((m) => `L${m.line}:${m.token}`)
        .join(", ");
      const suffix = matches.length > 5 ? ` (+${matches.length - 5} more)` : "";
      failures.push(
        `  - ${relPath}: found ${matches.length}, max allowed ${maxAllowed} [${sample}${suffix}]`,
      );
    }
  }

  for (const relPath of Object.keys(ALLOWLIST_BASELINE)) {
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath)) {
      staleAllowlist.push(`  - ${relPath} (file no longer exists; remove from ALLOWLIST_BASELINE)`);
    }
  }

  if (failures.length > 0 || staleAllowlist.length > 0) {
    console.error("[audit:ui] UI semantic token audit FAILED:");
    if (failures.length > 0) {
      console.error("Disallowed literal colors / palette classes detected:");
      console.error(failures.join("\n"));
    }
    if (staleAllowlist.length > 0) {
      console.error("Stale allowlist entries:");
      console.error(staleAllowlist.join("\n"));
    }
    console.error(
      "See .agents/rules/ui_design.md: use semantic theme tokens (bg-card, text-foreground, text-success, etc.) instead of literal palette/hex colors.",
    );
    process.exit(1);
  }

  console.log(
    `[audit:ui] OK (${totalChecked} TSX files scanned, 0 unauthorized literal color tokens).`,
  );
}

main();
