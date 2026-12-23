/**
 * Session terminal read-only inspection and Studio/Project skill discovery
 * MCP tool registrations for `studio-ui`.
 */
import { z } from "zod";
import { querySessionTerminals } from "../daemon/terminal-relay";
import { getProjectSkill, listProjectSkills } from "./project-extensions";
import { getStudioSkill, listStudioSkills } from "./studio-skills";
import { getStudioToolDescriptor } from "./studio-tools";
import { terminalConversation, terminalWorkspaceCwd } from "./terminal-access";
import type { RegisterStudioToolFn } from "./mcp-ui-types";

export function registerTerminalAndSkillTools(
  registerStudioTool: RegisterStudioToolFn,
  options: { isSkillEnabled: (name: string) => boolean },
): void {
  const { isSkillEnabled } = options;

  registerStudioTool(
    "list_session_terminals",
    {
      description: getStudioToolDescriptor("list_session_terminals")!.description,
      inputSchema: {},
    },
    async () => {
      const id = terminalConversation();
      const terminals = id && (await querySessionTerminals({ conversationId: id }));
      if (!terminals || id !== terminalConversation()) {
        return {
          isError: true,
          content: [{ type: "text", text: "当前连接未绑定会话，请用户在终端状态面板附上快照。" }],
        };
      }
      return { content: [{ type: "text", text: JSON.stringify({ terminals }) }] };
    },
  );

  registerStudioTool(
    "read_terminal_result",
    {
      description: getStudioToolDescriptor("read_terminal_result")!.description,
      inputSchema: { resultId: z.string().uuid().describe("list_session_terminals 返回的已授权结果 ID") },
    },
    async ({ resultId }) => {
      const id = terminalConversation();
      const result = id && (await querySessionTerminals({ conversationId: id, resultId }));
      if (!result || id !== terminalConversation()) {
        return { isError: true, content: [{ type: "text", text: "该结果未授权或已失效。" }] };
      }
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  );

  // 按需检索 Studio 内置技能 + 当前项目级（.agents/skills / .agent/skills / 插件）技能目录
  registerStudioTool(
    "list_studio_skills",
    {
      description: getStudioToolDescriptor("list_studio_skills")!.description,
      inputSchema: {},
    },
    async () => {
      const studioSkills = listStudioSkills()
        .filter((skill) => isSkillEnabled(skill.name))
        .map((s) => ({ ...s, scope: "studio" as const, source: null as string | null }));
      const workspaceCwd = terminalWorkspaceCwd();
      const projectSkills = workspaceCwd
        ? listProjectSkills(workspaceCwd).map((s) => ({
            name: s.name,
            title: s.title,
            description: s.description,
            scope: "project" as const,
            source: s.source,
          }))
        : [];
      const seenProject = new Set(projectSkills.map((s) => s.name));
      const merged = [
        ...projectSkills,
        ...studioSkills.filter((s) => !seenProject.has(s.name)),
      ];
      return {
        content: [
          {
            type: "text",
            text:
              `当前 AutumnFlow 已加载 ${merged.length} 个可用技能（项目级 ${projectSkills.length} 个，内置 ${studioSkills.length} 个）：\n` +
              merged
                .map((s) =>
                  `- **${s.name}**${s.scope === "project" ? " [项目级]" : ""}: ${s.title} — ${s.description}`,
                )
                .join("\n"),
          },
        ],
        structuredContent: { skills: merged },
      };
    },
  );

  // 按需读取 Studio / 项目级技能指导与 Schema 规范
  registerStudioTool(
    "get_studio_skill",
    {
      description: getStudioToolDescriptor("get_studio_skill")!.description,
      inputSchema: {
        name: z
          .string()
          .describe(
            "必填技能标识。图表规范传 'diagram-design'，交互卡片规范传 'generative-ui'；也可传项目级技能名，不确定时先调用 list_studio_skills 获取 name，不能省略此字段。",
          ),
      },
    },
    async ({ name }) => {
      const workspaceCwd = terminalWorkspaceCwd();
      const projectSkill = workspaceCwd ? getProjectSkill(workspaceCwd, name) : null;
      if (projectSkill) {
        return {
          content: [{ type: "text", text: projectSkill.content }],
          structuredContent: {
            name: projectSkill.name,
            title: projectSkill.title,
            path: projectSkill.path,
            scope: "project",
            source: projectSkill.source,
          },
        };
      }
      const skill = isSkillEnabled(name) ? getStudioSkill(name) : null;
      if (!skill) {
        return {
          content: [
            {
              type: "text",
              text: `未找到名称为 "${name}" 的技能。可用技能可通过 list_studio_skills 工具查看。`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: skill.content }],
        structuredContent: { name: skill.name, title: skill.title, path: skill.path, scope: "studio" },
      };
    },
  );
}
