/**
 * Read-only active-work inspection for the Electron quit/update guard.
 * Reads directly from `RuntimeManager` (active turns, pending permissions &
 * elicitations) + `listPtySessions()`.
 */
import { Hono } from "hono";
import { json } from "./shared";
import { getStudioCoreOrNull } from "../../studio-core";
import { getActiveDaemonClient } from "../../daemon";
import { listPtySessions } from "../pty";

export const activeWorkRouter = new Hono();

activeWorkRouter.get("/", async () => {
  const daemon = getActiveDaemonClient();
  const core = daemon ? null : getStudioCoreOrNull();
  const work =
    (daemon ? await daemon.activeWork() : null) ??
    core?.runtimeManager.inspectActiveWork() ?? {
      runningConversations: [],
      activeTurns: 0,
      pendingPermissions: 0,
      pendingElicitations: 0,
      connectedAgents: [],
    };

  const ptys = listPtySessions()
    .filter((pty) => !pty.exited)
    .map((pty) => ({ id: pty.id, cwd: pty.cwd, attached: pty.attached, grace: pty.grace }));

  const count =
    work.activeTurns + ptys.length + work.pendingPermissions + work.pendingElicitations;
  const summary = [
    work.activeTurns ? `${work.activeTurns} 个运行中的对话轮次` : "",
    ptys.length ? `${ptys.length} 个终端` : "",
    work.pendingPermissions ? `${work.pendingPermissions} 个待确认权限` : "",
    work.pendingElicitations ? `${work.pendingElicitations} 个待填写请求` : "",
  ]
    .filter(Boolean)
    .join("、");

  return json({
    ok: true,
    count,
    summary,
    active: {
      turns: work.runningConversations.map((conversationId) => ({ conversationId })),
      ptys,
      permissionsCount: work.pendingPermissions,
      elicitationsCount: work.pendingElicitations,
      connectedAgents: work.connectedAgents,
    },
  });
});
