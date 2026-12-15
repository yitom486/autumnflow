import { describe, expect, it } from "vitest";
import {
  hasStudioUiCallContext,
  isGenerativeTool,
  normalizeGenerativeToolName,
  resolveGenerativeToolName,
} from "../../src/components/assistant/generative-tool-matcher";

describe("generative-tool-matcher (strict false-positive prevention)", () => {
  it("never misclassifies shell / python3 / rg / edit / read commands mentioning generative tool names", () => {
    // Exact reproduction of OpenCode shell calls that edited toolkit.tsx
    const pythonEditShell = {
      id: "call_python_edit",
      kind: "execute",
      name: "shell",
      title: `python3 - <<'PY'\nfrom pathlib import Path\np = Path('src/components/assistant/toolkit.tsx')\nnew = '''show_interactive_card: ({ args }) => {}'''\nPY`,
      status: "completed",
      rawInput: {
        command: `python3 - <<'PY'\nfrom pathlib import Path\np = Path('src/components/assistant/toolkit.tsx')\nnew = '''tools["studio-ui"].render_editorial_diagram({})\nshow_interactive_card'''\nPY`,
      },
      rawOutput: { metadata: { status: "completed", exit: 0 }, exitCode: 0 },
    };
    expect(isGenerativeTool(pythonEditShell)).toBe(false);
    expect(resolveGenerativeToolName(pythonEditShell)).toBe("");

    // Shell grep/rg searching for generative tool names (with missing kind/name)
    const rgWithoutKind = {
      id: "call_rg",
      title: `/usr/bin/zsh -lc "rg -n 'show_interactive_card|render_editorial_diagram' src/"`,
      status: "completed",
      rawInput: {
        command: `/usr/bin/zsh -lc "rg -n 'show_interactive_card|render_editorial_diagram' src/"`,
      },
      rawOutput: "src/components/assistant/toolkit.tsx:230:  show_interactive_card: ({ args }) => {",
    };
    expect(isGenerativeTool(rgWithoutKind)).toBe(false);

    // Edit / read tools touching toolkit.tsx
    const editTool = {
      id: "call_edit",
      kind: "edit",
      name: "edit",
      title: "edit src/components/assistant/toolkit.tsx",
      status: "completed",
      rawInput: {
        path: "src/components/assistant/toolkit.tsx",
        oldString: "show_interactive_card: ({ args }) => {",
        newString: "show_interactive_card: ({ args, addResult }) => {",
      },
    };
    expect(isGenerativeTool(editTool)).toBe(false);

    // Raw stdout mentioning generative tool names on an unknown tool without matching name
    const noisyStdoutTool = {
      id: "call_noisy",
      title: "inspect output",
      status: "completed",
      rawOutput: 'Found references to prompt_form and render_react_sandbox in toolkit.tsx',
    };
    expect(isGenerativeTool(noisyStdoutTool)).toBe(false);

    // Shell script containing tools["studio-ui"] text must NOT pass hasStudioUiCallContext
    expect(hasStudioUiCallContext(`python3 -c 'print("tools[\\"studio-ui\\"].show_interactive_card()")'`)).toBe(false);
    expect(hasStudioUiCallContext(`rg 'studio-ui.render_editorial_diagram(' src/`)).toBe(false);
  });

  it("still recognizes all genuine studio-ui MCP, Antigravity call_mcp_tool, and OpenCode PTC calls", () => {
    // 1. Direct / namespaced MCP calls
    expect(resolveGenerativeToolName({ name: "show_interactive_card" })).toBe("show_interactive_card");
    expect(resolveGenerativeToolName({ name: "studio-ui__render_editorial_diagram", title: "架构图" })).toBe(
      "render_editorial_diagram",
    );
    expect(resolveGenerativeToolName({ name: "mcp__studio-ui__prompt_form" })).toBe("prompt_form");
    expect(resolveGenerativeToolName({ title: "studio-ui_render_editorial_diagram" })).toBe(
      "render_editorial_diagram",
    );

    // 2. Antigravity call_mcp_tool router
    expect(
      resolveGenerativeToolName({
        name: "call_mcp_tool",
        title: "Call Mcp Tool",
        rawInput: {
          ServerName: "studio-ui",
          ToolName: "render_editorial_diagram",
          Arguments: { title: "Flow", diagramType: "flowchart", data: { steps: [] } },
        },
      }),
    ).toBe("render_editorial_diagram");
    expect(
      resolveGenerativeToolName({
        name: "call_mcp_tool",
        title: "Call Mcp Tool",
        rawInput: {
          ServerName: "other-server",
          ToolName: "show_interactive_card",
          Arguments: {},
        },
      }),
    ).toBe("");

    // 3. OpenCode PTC execute sandbox (kind="other", explicit tools["studio-ui"].<tool>(...))
    expect(
      resolveGenerativeToolName({
        id: "call_ptc",
        title: "execute",
        kind: "other",
        rawInput: {
          code: 'await tools["studio-ui"].show_interactive_card({ title: "选型", cardType: "decision", data: { options: [] } });',
        },
        rawOutput: {
          metadata: { toolCalls: [{ tool: "studio-ui.show_interactive_card", status: "completed" }] },
        },
      }),
    ).toBe("show_interactive_card");

    // 4. Legacy direct title JS call syntax
    expect(
      resolveGenerativeToolName({
        id: "call_legacy",
        title: 'await tools["studio-ui"].prompt_form({ title: "Redis", fields: [] })',
      }),
    ).toBe("prompt_form");
    expect(normalizeGenerativeToolName('await tools["studio-ui"].prompt_form({ title: "Redis" })')).toBe(
      "prompt_form",
    );

    // 5. AutumnFlow Pi Code Mode execute_code: promotes ONLY when presentations[] is non-empty
    expect(
      resolveGenerativeToolName({
        id: "call_cm_data",
        name: "mcp__studio-ui__execute_code",
        title: "execute_code",
        kind: "mcp",
        rawInput: { code: "return await tools.list_studio_skills();" },
        rawOutput: {
          structuredContent: {
            ok: true,
            kind: "codemode-result",
            presentations: [],
          },
        },
      }),
    ).toBe("");

    expect(
      resolveGenerativeToolName({
        id: "call_cm_ui",
        name: "mcp__studio-ui__execute_code",
        title: "execute_code",
        kind: "mcp",
        rawInput: { code: "return await tools.present_gen_ui({ ... });" },
        rawOutput: {
          structuredContent: {
            ok: true,
            kind: "codemode-result",
            presentations: [
              {
                toolName: "present_gen_ui",
                args: { title: "Demo" },
                structuredContent: { kind: "gen-ui", title: "Demo" },
              },
            ],
          },
        },
      }),
    ).toBe("codemode_presentations");
  });
});
