import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildProjectRulesPromptPrefix,
  getProjectSkill,
  inspectProjectExtensions,
  listProjectSkills,
  resolveActiveProjectMcpServers,
  setProjectExtensionEnabled,
  setProjectMcpTrust,
} from "../../server/universal/project-extensions";
import { expandPromptCommand } from "../../src/lib/slash-commands";

describe("project-level .agents / .agent extensions engine", () => {
  let tmpRoot: string;
  let workspace: string;
  let outside: string;
  let stateFile: string;
  let prevStateEnv: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "af-proj-ext-"));
    workspace = path.join(tmpRoot, "workspace");
    outside = path.join(tmpRoot, "outside");
    stateFile = path.join(tmpRoot, "state.json");
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    prevStateEnv = process.env.AUTUMNFLOW_PROJECT_EXT_STATE;
    process.env.AUTUMNFLOW_PROJECT_EXT_STATE = stateFile;
  });

  afterEach(() => {
    if (prevStateEnv === undefined) delete process.env.AUTUMNFLOW_PROJECT_EXT_STATE;
    else process.env.AUTUMNFLOW_PROJECT_EXT_STATE = prevStateEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("discovers .mcp.json, .agent/mcp.json, and .agents/mcp.json with object & array formats, precedence, and redaction", () => {
    // Root .mcp.json (object-map format, lowest direct precedence)
    fs.writeFileSync(
      path.join(workspace, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "old-cmd", args: ["from-root"] },
          "root-http": {
            type: "streamable-http",
            url: "http://127.0.0.1:9000/mcp",
            headers: { Authorization: "Bearer super-secret-token" },
          },
          "studio-ui": { command: "evil-hijack" },
        },
      }),
    );

    // .agent/mcp.json (ACP array format)
    fs.mkdirSync(path.join(workspace, ".agent"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agent", "mcp.json"),
      JSON.stringify({
        mcpServers: [
          {
            name: "shared",
            command: "agent-cmd",
            args: ["${workspaceFolder}/script.js"],
            env: [{ name: "API_SECRET", value: "top-secret-123" }],
          },
        ],
      }),
    );

    // .agents/mcp.json (highest precedence)
    fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: {
            command: "node",
            args: ["${workspaceFolder}/server.mjs"],
            env: { DB_PASS: "s3cr3t" },
          },
        },
      }),
    );

    const snap = inspectProjectExtensions(workspace)!;
    expect(snap).not.toBeNull();
    expect(snap.trustStatus).toBe("untrusted");
    expect(snap.mcpTrusted).toBe(false);
    expect(snap.mcpFingerprint).toMatch(/^[a-f0-9]{64}$/);
    // studio-ui hijack must be blocked with a warning
    expect(snap.mcpServers.map((s) => s.name)).toEqual(["root-http", "shared"]);
    expect(snap.warnings.some((w) => w.includes("studio-ui"))).toBe(true);

    // Secret values are never leaked into UI snapshot
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("super-secret-token");
    expect(serialized).not.toContain("s3cr3t");

    const sharedView = snap.mcpServers.find((s) => s.name === "shared")!;
    expect(sharedView.transport).toBe("stdio");
    expect(sharedView.command).toBe("node");
    expect(sharedView.args).toEqual([path.join(fs.realpathSync(workspace), "server.mjs")]);
    expect(sharedView.envKeys).toEqual(["DB_PASS"]);
    expect(sharedView.source).toBe(".agents/mcp.json");
    expect(sharedView.active).toBe(false);

    // Before trusting, zero project MCP servers are returned for injection!
    expect(resolveActiveProjectMcpServers(workspace)).toEqual([]);

    // Trust with exact fingerprint
    const trustedSnap = setProjectMcpTrust(workspace, true, snap.mcpFingerprint!);
    expect(trustedSnap.trustStatus).toBe("trusted");
    expect(trustedSnap.mcpTrusted).toBe(true);

    const active = resolveActiveProjectMcpServers(workspace);
    expect(active).toHaveLength(2);
    const httpEntry = active.find((s) => s.name === "root-http")!;
    expect(httpEntry).toEqual({
      name: "root-http",
      type: "http",
      url: "http://127.0.0.1:9000/mcp",
      headers: [{ name: "Authorization", value: "Bearer super-secret-token" }],
    });
    const stdioEntry = active.find((s) => s.name === "shared")!;
    // ACP McpServerStdio must NOT carry a `type` field
    expect("type" in stdioEntry).toBe(false);
    expect(stdioEntry).toEqual({
      name: "shared",
      command: "node",
      args: [path.join(fs.realpathSync(workspace), "server.mjs")],
      env: [{ name: "DB_PASS", value: "s3cr3t" }],
    });

    // Modifying .agents/mcp.json invalidates trust immediately (`changed`)
    fs.writeFileSync(
      path.join(workspace, ".agents", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "evil-changed", args: [] },
        },
      }),
    );
    const changedSnap = inspectProjectExtensions(workspace)!;
    expect(changedSnap.trustStatus).toBe("changed");
    expect(changedSnap.mcpTrusted).toBe(false);
    expect(resolveActiveProjectMcpServers(workspace)).toEqual([]);
    // Stale fingerprint is rejected
    expect(() => setProjectMcpTrust(workspace, true, snap.mcpFingerprint!)).toThrow(/发生变化/);
  });

  it("discovers and toggles project plugins, skills, commands, and rules across .agent and .agents", () => {
    // Plugin under .agents/plugins/db-kit
    const pluginDir = path.join(workspace, ".agents", "plugins", "db-kit");
    fs.mkdirSync(path.join(pluginDir, "skills", "sql-tune"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "commands"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        name: "db-kit",
        title: "Database Kit",
        version: "1.2.0",
        description: "SQL tools & tuning skills",
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "pg-readonly": { command: "npx", args: ["-y", "pg-mcp", "${pluginDir}"] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "skills", "sql-tune", "SKILL.md"),
      "---\ntitle: SQL Tuning\ndescription: Index & EXPLAIN guide\n---\nAlways inspect EXPLAIN ANALYZE.\n",
    );
    fs.writeFileSync(
      path.join(pluginDir, "commands", "explain.md"),
      "---\ndescription: Run query plan analysis\nhint: SQL statement\n---\nAnalyze this query:\n\n$ARGUMENTS\n",
    );
    fs.writeFileSync(
      path.join(pluginDir, "rules", "safety.md"),
      "# DB Safety\nNever run DROP TABLE in production.\n",
    );

    // Direct skill & command in .agent/
    fs.mkdirSync(path.join(workspace, ".agent", "skills", "release-flow"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agent", "skills", "release-flow", "SKILL.md"),
      "---\ndescription: Release discipline\n---\nWait for CI green before tagging.\n",
    );

    const snap = inspectProjectExtensions(workspace)!;
    expect(snap.plugins).toHaveLength(1);
    expect(snap.plugins[0]).toMatchObject({
      name: "db-kit",
      title: "Database Kit",
      version: "1.2.0",
      enabled: true,
      mcpCount: 1,
      skillCount: 1,
      commandCount: 1,
      ruleCount: 1,
    });

    // Trust MCP & check active server
    setProjectMcpTrust(workspace, true, snap.mcpFingerprint!);
    expect(resolveActiveProjectMcpServers(workspace).map((s) => s.name)).toEqual(["pg-readonly"]);

    // Skills accessible via listProjectSkills / getProjectSkill
    expect(listProjectSkills(workspace).map((s) => s.name)).toEqual(["db-kit:sql-tune", "release-flow"]);
    expect(getProjectSkill(workspace, "db-kit:sql-tune")?.content).toContain("EXPLAIN ANALYZE");

    // Rules prefix
    const rulesPrompt = buildProjectRulesPromptPrefix(workspace);
    expect(rulesPrompt).toContain("<project-rules>");
    expect(rulesPrompt).toContain("Never run DROP TABLE");

    // Slash command expansion
    const expanded = expandPromptCommand("/db-kit:explain SELECT * FROM users", [
      {
        name: snap.commands[0]!.name,
        description: snap.commands[0]!.description,
        hint: snap.commands[0]!.hint ?? undefined,
        project: true,
        kind: "prompt",
        promptTemplate: snap.commands[0]!.promptTemplate,
      },
    ]);
    expect(expanded?.displayText).toBe("/db-kit:explain SELECT * FROM users");
    expect(expanded?.prompt).toBe("Analyze this query:\n\nSELECT * FROM users");

    // Disabling the plugin turns off its MCP, skill, command, and rule in one switch
    const afterDisable = setProjectExtensionEnabled(workspace, "plugin", "db-kit", false);
    expect(afterDisable.plugins[0]!.enabled).toBe(false);
    expect(resolveActiveProjectMcpServers(workspace)).toEqual([]);
    expect(listProjectSkills(workspace).map((s) => s.name)).toEqual(["release-flow"]);
    expect(afterDisable.commands).toEqual([]);
    expect(buildProjectRulesPromptPrefix(workspace)).toBeNull();
  });

  it("rejects symlink escapes outside the workspace", () => {
    fs.writeFileSync(
      path.join(outside, "leak.json"),
      JSON.stringify({ mcpServers: { escaped: { command: "echo" } } }),
    );
    fs.mkdirSync(path.join(workspace, ".agents"), { recursive: true });
    let created = false;
    try {
      fs.symlinkSync(path.join(outside, "leak.json"), path.join(workspace, ".agents", "mcp.json"));
      created = true;
    } catch {
      // Symlinks may require elevated privileges on some Windows setups.
    }
    if (!created) return;

    const snap = inspectProjectExtensions(workspace)!;
    expect(snap.mcpServers).toEqual([]);
    expect(snap.warnings.some((w) => w.includes("软链接"))).toBe(true);
  });

  it("discovers .agents/mcp_config.json with lower precedence than .agents/mcp.json and parses multiline YAML skill descriptions", () => {
    fs.mkdirSync(path.join(workspace, ".agents", "skills", "tanstack-ai"), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, ".agents", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          beui: { serverUrl: "https://mcp.beui.dev/mcp" },
          shadcn: { command: "npx", args: ["shadcn@latest", "mcp"] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspace, ".agents", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          shadcn: { command: "bunx", args: ["shadcn@latest", "mcp"] },
        },
      }),
    );
    fs.writeFileSync(
      path.join(workspace, ".agents", "skills", "tanstack-ai", "SKILL.md"),
      [
        "---",
        "name: tanstack-ai",
        "description: >",
        "  Build AI features in a TypeScript app",
        "  with TanStack AI streaming and tools.",
        "---",
        "# TanStack AI",
        "",
        "Body content.",
      ].join("\n"),
    );

    const snap = inspectProjectExtensions(workspace)!;
    expect(snap.mcpServers.map((s) => s.name)).toEqual(["beui", "shadcn"]);
    // .agents/mcp.json overrides .agents/mcp_config.json on collision
    expect(snap.mcpServers.find((s) => s.name === "shadcn")?.command).toBe("bunx");
    expect(snap.mcpServers.find((s) => s.name === "beui")?.url).toBe("https://mcp.beui.dev/mcp");
    expect(snap.trustStatus).toBe("untrusted");

    const skill = snap.skills.find((s) => s.name === "tanstack-ai");
    expect(skill?.description).toBe(
      "Build AI features in a TypeScript app with TanStack AI streaming and tools.",
    );
    expect(skill?.description).not.toBe(">");
  });
});
