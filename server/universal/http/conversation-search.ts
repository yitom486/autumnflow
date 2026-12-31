/**
 * Cross-conversation transcript search endpoint (`/api/universal/conversations/search`).
 */
import { Hono } from "hono";
import { getStudioCoreOrNull } from "../../studio-core";
import { json } from "./shared";

export const conversationSearchRouter = new Hono();

conversationSearchRouter.get("/search", async (c) => {
  const q = (c.req.query("q") || "").trim();
  const limitRaw = Number.parseInt(c.req.query("limit") || "", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 60) : 25;
  if (!q) return json({ ok: true, hits: [] });
  if (q.length > 200) return json({ ok: false, error: "搜索关键词过长（上限 200 字符）" }, 400);

  const core = getStudioCoreOrNull();
  if (!core) return json({ ok: true, hits: [] });

  const hits = await core.kernel.searchConversations(q, { limit });
  return json({ ok: true, hits });
});
