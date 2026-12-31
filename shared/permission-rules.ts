/**
 * Fine-grained permission Allow / Deny Rulebook shared by host evaluation
 * (`InteractionBroker`) and frontend UI (`PermissionRulesModal` + `InteractionPanel`).
 *
 * Security invariants:
 * - `deny` rules ALWAYS take precedence over `allow` rules.
 * - `allow` rules NEVER bypass structured questions, security warnings, or
 *   high-risk operations (`opsRisk.level === "high"`).
 */

export type PermissionRuleEffect = "allow" | "deny";

export type PermissionRuleMatcherType =
  | "command_prefix"
  | "command_glob"
  | "path_glob"
  | "tool_name";

export type PermissionRuleScope = "global" | "workspace";

export interface PermissionRule {
  id: string;
  effect: PermissionRuleEffect;
  matcherType: PermissionRuleMatcherType;
  pattern: string;
  scope: PermissionRuleScope;
  workspaceCwd: string | null;
  enabled: boolean;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertPermissionRuleInput {
  id?: string;
  effect: PermissionRuleEffect;
  matcherType: PermissionRuleMatcherType;
  pattern: string;
  scope: PermissionRuleScope;
  workspaceCwd?: string | null;
  enabled?: boolean;
  note?: string | null;
}

export interface PermissionRuleEvalTarget {
  command?: string | null;
  path?: string | null;
  toolName?: string | null;
  title?: string | null;
  cwd?: string | null;
  isHighRisk: boolean;
  isQuestion: boolean;
  hasSecurityWarning: boolean;
}

export interface PermissionRuleEvalResult {
  decision: "allow" | "deny";
  rule: PermissionRule;
}

export interface SuggestedPermissionRule {
  matcherType: PermissionRuleMatcherType;
  pattern: string;
  label: string;
}

export function isValidRuleEffect(value: unknown): value is PermissionRuleEffect {
  return value === "allow" || value === "deny";
}

export function isValidRuleMatcherType(value: unknown): value is PermissionRuleMatcherType {
  return (
    value === "command_prefix" ||
    value === "command_glob" ||
    value === "path_glob" ||
    value === "tool_name"
  );
}

export function isValidRuleScope(value: unknown): value is PermissionRuleScope {
  return value === "global" || value === "workspace";
}

function normalizePath(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "");
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\0DOUBLE_STAR_SLASH\0")
    .replace(/\*\*/g, "\0DOUBLE_STAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".")
    .replace(/\0DOUBLE_STAR_SLASH\0/g, "(?:.*/)?")
    .replace(/\0DOUBLE_STAR\0/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function commandGlobToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

/** Strip common shell wrapper prefixes like `/bin/zsh -lc '...'` to match the underlying command. */
export function unwrapShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const shellWrap = /^(?:\/[^\s]*\/)?(?:bash|zsh|sh|fish|pwsh)\s+-(?:l?c|c)\s+(['"])([\s\S]*)\1$/i.exec(
    trimmed,
  );
  if (shellWrap?.[2]) return shellWrap[2].trim();
  return trimmed;
}

function matchesRule(rule: PermissionRule, target: PermissionRuleEvalTarget): boolean {
  const pattern = rule.pattern.trim();
  if (!pattern) return false;

  if (rule.scope === "workspace") {
    if (!rule.workspaceCwd || !target.cwd) return false;
    if (normalizePath(rule.workspaceCwd) !== normalizePath(target.cwd)) return false;
  }

  const rawCommand = (target.command || target.title || "").trim();
  const command = rawCommand ? unwrapShellCommand(rawCommand) : "";
  const targetPath = target.path ? normalizePath(target.path.trim()) : "";
  const toolName = (target.toolName || "").trim();

  switch (rule.matcherType) {
    case "command_prefix": {
      if (!command) return false;
      const normCmd = command.replace(/\s+/g, " ");
      const normPrefix = pattern.replace(/\s+/g, " ");
      // Must match either exact command or prefix followed by space/separator (never partial token).
      return (
        normCmd === normPrefix ||
        normCmd.startsWith(`${normPrefix} `) ||
        normCmd.startsWith(`${normPrefix}\t`)
      );
    }
    case "command_glob": {
      if (!command) return false;
      return commandGlobToRegExp(pattern).test(command);
    }
    case "path_glob": {
      const candidates = [targetPath];
      // Also inspect path-like tokens inside commands (e.g. `cat .env.local` or `cat ~/.ssh/id_ed25519`).
      if (command) {
        for (const token of command.split(/\s+/)) {
          const clean = token.replace(/^['"`]+|['"`]+$/g, "");
          if (clean.includes("/") || clean.startsWith(".env") || clean.startsWith("~")) {
            candidates.push(normalizePath(clean));
          }
        }
      }
      const rx = globToRegExp(normalizePath(pattern));
      const suffixRx = !pattern.startsWith("**/") ? globToRegExp(`**/${normalizePath(pattern)}`) : null;
      return candidates.some((cand) => {
        if (!cand) return false;
        return rx.test(cand) || Boolean(suffixRx?.test(cand));
      });
    }
    case "tool_name": {
      if (!toolName) return false;
      return commandGlobToRegExp(pattern).test(toolName);
    }
    default: {
      const _exhaustive: never = rule.matcherType;
      return _exhaustive;
    }
  }
}

export function evaluatePermissionRules(
  rules: readonly PermissionRule[],
  target: PermissionRuleEvalTarget,
): PermissionRuleEvalResult | null {
  const activeRules = rules.filter((r) => r.enabled);
  if (activeRules.length === 0) return null;

  // 1. Deny rules ALWAYS take precedence.
  for (const rule of activeRules) {
    if (rule.effect !== "deny") continue;
    if (matchesRule(rule, target)) {
      return { decision: "deny", rule };
    }
  }

  // 2. Allow rules NEVER bypass questions, security warnings, or high-risk ops.
  if (target.isQuestion || target.hasSecurityWarning || target.isHighRisk) {
    return null;
  }

  for (const rule of activeRules) {
    if (rule.effect !== "allow") continue;
    if (matchesRule(rule, target)) {
      return { decision: "allow", rule };
    }
  }

  return null;
}

/**
 * Derive a conservative, human-readable suggested allow rule from a tool call
 * (used for the one-click "记住此规则" button in `InteractionPanel`).
 */
export function deriveSuggestedAllowRule(
  tool: Record<string, unknown> | null,
): SuggestedPermissionRule | null {
  if (!tool) return null;
  const rawInput =
    tool.rawInput && typeof tool.rawInput === "object" && !Array.isArray(tool.rawInput)
      ? (tool.rawInput as Record<string, unknown>)
      : null;
  const rawCmd =
    (typeof tool.command === "string" && tool.command.trim()) ||
    (typeof rawInput?.command === "string" && rawInput.command.trim()) ||
    "";

  if (rawCmd) {
    const unwrapped = unwrapShellCommand(rawCmd);
    // Reject multi-line scripts or compound shell chains (`&&`, `;`, `|`) for safe prefix derivation.
    if (/[\n;&|<>`]/.test(unwrapped)) return null;
    const tokens = unwrapped.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return null;
    const first = tokens[0];
    // For common CLI runners (`git`, `bun`, `npm`, `pnpm`, `yarn`, `cargo`, `go`, `pytest`, `docker`, `kubectl`),
    // include the subcommand (`bun test`, `git status`, `cargo check`) so the rule stays narrow.
    const SUBCOMMAND_RUNNERS = new Set([
      "git",
      "bun",
      "bunx",
      "npm",
      "npx",
      "pnpm",
      "yarn",
      "cargo",
      "go",
      "docker",
      "kubectl",
      "gh",
      "cf",
      "wrangler",
    ]);
    const prefix =
      SUBCOMMAND_RUNNERS.has(first) && tokens[1] && !tokens[1].startsWith("-")
        ? `${first} ${tokens[1]}`
        : first;
    // Never suggest remembering generic shell binaries directly.
    if (/^(?:sh|bash|zsh|fish|sudo|rm|dd|mkfs|chmod|chown|curl|wget|ssh|scp|rsync)$/i.test(first)) {
      return null;
    }
    return {
      matcherType: "command_prefix",
      pattern: prefix,
      label: `记住允许「${prefix} *」`,
    };
  }

  const toolName = typeof tool.name === "string" ? tool.name.trim() : "";
  if (toolName && !/^(?:bash|shell|exec|execute|run_command)$/i.test(toolName)) {
    return {
      matcherType: "tool_name",
      pattern: toolName,
      label: `记住允许工具「${toolName}」`,
    };
  }

  return null;
}
