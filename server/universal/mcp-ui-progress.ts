/**
 * Live focus & task step checklist MCP tool registrations (`report_focus` /
 * `report_steps`) for `studio-ui`.
 *
 * Allows ANY ACP runtime (even headless CLIs without native `update_focus` /
 * `plan` events) to drive AutumnFlow's first-class live focus line and
 * TodoList step checklist directly via Durable `LiveTurnDoc` + Chord sync.
 */
import { z } from "zod";
import type { DurablePlanEntry } from "../../shared/durable-types";
import { getStudioCoreOrNull } from "../studio-core";
import { getStudioToolDescriptor } from "./studio-tools";
import { terminalConversation } from "./terminal-access";
import type { RegisterStudioToolFn } from "./mcp-ui-types";

const STEP_STATUS_ENUM = z.enum([
  "pending",
  "in_progress",
  "completed",
  "done",
  "skipped",
  "cancelled",
  "failed",
]);

function normalizeReportedStepStatus(
  status: z.infer<typeof STEP_STATUS_ENUM>,
): "pending" | "in_progress" | "completed" | "cancelled" {
  if (status === "done" || status === "completed") return "completed";
  if (status === "in_progress") return "in_progress";
  if (status === "skipped" || status === "cancelled" || status === "failed") return "cancelled";
  return "pending";
}

export function registerProgressTools(registerStudioTool: RegisterStudioToolFn): void {
  registerStudioTool(
    "report_focus",
    {
      title: getStudioToolDescriptor("report_focus")!.title,
      description: getStudioToolDescriptor("report_focus")!.description,
      inputSchema: {
        focus: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .describe("简洁的进行时阶段概述（3-12 字，如 '核查 Git 差异与权限边界'）"),
      },
    },
    async ({ focus }) => {
      const cleanFocus = focus.trim();
      const conversationId = terminalConversation();
      const core = getStudioCoreOrNull();
      if (conversationId != null && core) {
        await core.kernel.patchLiveTurn(
          conversationId,
          (live) => {
            if (!live.active) return;
            live.focusSummary = cleanFocus;
            live.statusHint = cleanFocus;
          },
          "immediate",
        );
      }
      return {
        content: [{ type: "text", text: "OK" }],
        structuredContent: { kind: "studio-focus", focus: cleanFocus },
      };
    },
  );

  registerStudioTool(
    "report_steps",
    {
      title: getStudioToolDescriptor("report_steps")!.title,
      description: getStudioToolDescriptor("report_steps")!.description,
      inputSchema: {
        steps: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(200).describe("简短祈使句步骤标题"),
              status: STEP_STATUS_ENUM.default("pending").describe(
                "步骤状态：pending / in_progress / completed / cancelled",
              ),
              priority: z.string().trim().max(40).optional().describe("可选优先级或标签"),
            }),
          )
          .min(1)
          .max(20)
          .describe("完整有序步骤列表；每次调用替换上一份清单"),
      },
    },
    async ({ steps }) => {
      const entries: DurablePlanEntry[] = steps.map((step) => ({
        content: step.title.trim(),
        priority: step.priority?.trim() || null,
        status: normalizeReportedStepStatus(step.status),
      }));
      const activeStep = entries.find((entry) => entry.status === "in_progress") ?? null;
      const conversationId = terminalConversation();
      const core = getStudioCoreOrNull();
      if (conversationId != null && core) {
        await core.kernel.patchLiveTurn(
          conversationId,
          (live) => {
            if (!live.active) return;
            const focusCameFromPlan = Boolean(
              live.focusSummary &&
                (live.plan.some((p) => p.content === live.focusSummary) ||
                  entries.some((p) => p.content === live.focusSummary)),
            );
            live.plan = entries;
            if (activeStep && (!live.focusSummary || focusCameFromPlan)) {
              live.focusSummary = activeStep.content;
              live.statusHint = activeStep.content;
            }
          },
          "immediate",
        );
      }
      return {
        content: [{ type: "text", text: "OK" }],
        structuredContent: { kind: "studio-steps", steps: entries },
      };
    },
  );
}
