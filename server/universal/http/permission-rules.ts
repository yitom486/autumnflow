/**
 * HTTP routes for Fine-grained Permission Allow / Deny Rules (`/api/universal/permission-rules`).
 */
import { Hono } from "hono";
import type { UpsertPermissionRuleInput } from "../../../shared/permission-rules";
import {
  deletePermissionRule,
  listPermissionRules,
  togglePermissionRule,
  upsertPermissionRule,
} from "../permission-rules-store";
import { json } from "./shared";

export const permissionRulesRouter = new Hono();

permissionRulesRouter.get("/", () => {
  return json({ ok: true, rules: listPermissionRules() });
});

permissionRulesRouter.post("/", async (c) => {
  try {
    const body = (await c.req.json()) as Partial<UpsertPermissionRuleInput>;
    const rule = upsertPermissionRule({
      id: typeof body.id === "string" ? body.id : undefined,
      effect: body.effect ?? "allow",
      matcherType: body.matcherType ?? "command_prefix",
      pattern: typeof body.pattern === "string" ? body.pattern : "",
      scope: body.scope ?? "global",
      workspaceCwd: typeof body.workspaceCwd === "string" ? body.workspaceCwd : null,
      enabled: typeof body.enabled === "boolean" ? body.enabled : true,
      note: typeof body.note === "string" ? body.note : null,
    });
    return json({ ok: true, rule });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

permissionRulesRouter.patch("/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const body = (await c.req.json()) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") {
      return json({ ok: false, error: "enabled 必须为布尔值" }, 400);
    }
    const rule = togglePermissionRule(id, body.enabled);
    if (!rule) return json({ ok: false, error: "规则不存在" }, 404);
    return json({ ok: true, rule });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

permissionRulesRouter.delete("/:id", (c) => {
  const id = c.req.param("id");
  const removed = deletePermissionRule(id);
  return json({ ok: true, removed });
});
