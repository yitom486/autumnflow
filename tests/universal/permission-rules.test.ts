import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveSuggestedAllowRule,
  evaluatePermissionRules,
  unwrapShellCommand,
} from "../../shared/permission-rules";
import {
  clearPermissionRulesCache,
  deletePermissionRule,
  evaluateStoredPermissionRules,
  listPermissionRules,
  togglePermissionRule,
  upsertPermissionRule,
} from "../../server/universal/permission-rules-store";

describe("Fine-grained Permission Allow / Deny Rulebook", () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-perm-rules-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    clearPermissionRulesCache();
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("prioritizes deny over allow, enforces workspace scope, and never bypasses high-risk redlines", () => {
    const allowBun = {
      id: "r1",
      effect: "allow" as const,
      matcherType: "command_prefix" as const,
      pattern: "bun test",
      scope: "global" as const,
      workspaceCwd: null,
      enabled: true,
      note: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const denyEnv = {
      id: "r2",
      effect: "deny" as const,
      matcherType: "path_glob" as const,
      pattern: "**/.env*",
      scope: "global" as const,
      workspaceCwd: null,
      enabled: true,
      note: null,
      createdAt: 2,
      updatedAt: 2,
    };
    const allowWsOnly = {
      id: "r3",
      effect: "allow" as const,
      matcherType: "command_prefix" as const,
      pattern: "cargo check",
      scope: "workspace" as const,
      workspaceCwd: "/repo/rust-svc",
      enabled: true,
      note: null,
      createdAt: 3,
      updatedAt: 3,
    };

    // Standard `bun test` matches global allow
    expect(
      evaluatePermissionRules([allowBun, denyEnv], {
        command: "/bin/zsh -lc 'bun test tests/foo.test.ts'",
        isHighRisk: false,
        isQuestion: false,
        hasSecurityWarning: false,
      })?.decision,
    ).toBe("allow");

    // Partial prefix (`bun testing`) must NOT match `bun test`
    expect(
      evaluatePermissionRules([allowBun], {
        command: "bun testing",
        isHighRisk: false,
        isQuestion: false,
        hasSecurityWarning: false,
      }),
    ).toBeNull();

    // Deny rule beats allow rule even when command matches allow prefix
    expect(
      evaluatePermissionRules([allowBun, denyEnv], {
        command: "bun test .env.production",
        isHighRisk: false,
        isQuestion: false,
        hasSecurityWarning: false,
      })?.decision,
    ).toBe("deny");

    // High-risk ops, questions, and security warnings NEVER auto-allow
    expect(
      evaluatePermissionRules([allowBun], {
        command: "bun test",
        isHighRisk: true,
        isQuestion: false,
        hasSecurityWarning: false,
      }),
    ).toBeNull();

    // Workspace-scoped rule applies only to its workspace
    expect(
      evaluatePermissionRules([allowWsOnly], {
        command: "cargo check --all",
        cwd: "/repo/rust-svc",
        isHighRisk: false,
        isQuestion: false,
        hasSecurityWarning: false,
      })?.decision,
    ).toBe("allow");
    expect(
      evaluatePermissionRules([allowWsOnly], {
        command: "cargo check --all",
        cwd: "/repo/other",
        isHighRisk: false,
        isQuestion: false,
        hasSecurityWarning: false,
      }),
    ).toBeNull();
  });

  it("derives safe suggested allow rules and rejects unsafe compound or shell commands", () => {
    expect(unwrapShellCommand("/usr/bin/zsh -lc 'bun test tests/a.test.ts'")).toBe(
      "bun test tests/a.test.ts",
    );
    expect(
      deriveSuggestedAllowRule({ rawInput: { command: "bun test tests/a.test.ts" } }),
    ).toMatchObject({ matcherType: "command_prefix", pattern: "bun test" });
    expect(
      deriveSuggestedAllowRule({ rawInput: { command: "git status && rm -rf /tmp/x" } }),
    ).toBeNull();
    expect(deriveSuggestedAllowRule({ rawInput: { command: "sudo apt update" } })).toBeNull();
    expect(deriveSuggestedAllowRule({ name: "mcp__simhub__list_cards" })).toMatchObject({
      matcherType: "tool_name",
      pattern: "mcp__simhub__list_cards",
    });
  });

  it("persists, toggles, evaluates, and deletes rules cleanly on disk", async () => {
    const storeDir = await makeTempDir();
    const rule = upsertPermissionRule(
      {
        effect: "deny",
        matcherType: "path_glob",
        pattern: "**/.ssh/*",
        scope: "global",
      },
      { storeDir },
    );
    expect(listPermissionRules({ storeDir })).toHaveLength(1);
    expect(
      evaluateStoredPermissionRules(
        {
          path: "/home/user/.ssh/id_ed25519",
          isHighRisk: false,
          isQuestion: false,
          hasSecurityWarning: false,
        },
        { storeDir },
      )?.decision,
    ).toBe("deny");

    togglePermissionRule(rule.id, false, { storeDir });
    expect(
      evaluateStoredPermissionRules(
        {
          path: "/home/user/.ssh/id_ed25519",
          isHighRisk: false,
          isQuestion: false,
          hasSecurityWarning: false,
        },
        { storeDir },
      ),
    ).toBeNull();

    expect(deletePermissionRule(rule.id, { storeDir })).toBe(true);
    expect(listPermissionRules({ storeDir })).toHaveLength(0);
  });
});
