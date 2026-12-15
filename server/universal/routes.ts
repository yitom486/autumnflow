/**
 * Universal AutumnFlow HTTP gateway routes (`/api/universal/*`).
 *
 * Agent/conversation/turn/interaction state now flows natively over Chord
 * (`/api/chord` WebSocket). This router retains OS/workspace/file/git/search/
 * PTY/capabilities/active-work/DeepSeek-credential HTTP endpoints.
 */
import { Hono } from "hono";
import { corsHeaders, requireAuth } from "./security";
import { json } from "./http/shared";
import { agentsRouter } from "./http/agents";
import { activeWorkRouter } from "./http/active-work";
import { workspaceRouter } from "./http/workspace";
import { terminalRouter } from "./http/terminal";
import { filesRouter } from "./http/files";
import { gitRouter } from "./http/git";
import { searchRouter } from "./http/search";
import { capabilitiesRouter } from "./http/capabilities";
import { observabilityRouter } from "./http/observability";
import { artifactsRouter } from "./http/artifacts";
import { getMcpUiServerInfo } from "./mcp-ui-server";
import { getStudioMcpHealthSnapshot } from "../runtime/mcp-health";
import { getActiveDaemonClient } from "../daemon";

export { gatewayErrorBody } from "./http/shared";
export type { GitFileChange } from "./http/git";

const universal = new Hono().basePath("/api/universal");

universal.use("*", async (c, next) => {
  if (c.req.method === "OPTIONS") return new Response(null, { status: 204 });
  const denied = requireAuth(c.req.raw);
  if (denied) return denied;
  await next();
});

// When attached to a detached StudioCore daemon, forward StudioCore-backed
// utility routes transparently so the gateway never opens SQLite or spawns agents.
universal.all("/agents*", async (c, next) => {
  const daemon = getActiveDaemonClient();
  const pathname = new URL(c.req.url).pathname;
  if (!daemon || /\/credentials\/?$/.test(pathname)) {
    return next();
  }
  const suffix = pathname.slice("/api/universal".length);
  return daemon.proxyUniversalRequest(`/daemon/universal${suffix}`, c.req.raw);
});

universal.all("/capabilities*", async (c, next) => {
  const daemon = getActiveDaemonClient();
  if (!daemon) return next();
  const pathname = new URL(c.req.url).pathname;
  const suffix = pathname.slice("/api/universal".length);
  return daemon.proxyUniversalRequest(`/daemon/universal${suffix}`, c.req.raw);
});

universal.all("/observability*", async (c, next) => {
  const daemon = getActiveDaemonClient();
  if (!daemon) return next();
  const pathname = new URL(c.req.url).pathname;
  const suffix = pathname.slice("/api/universal".length);
  return daemon.proxyUniversalRequest(`/daemon/universal${suffix}`, c.req.raw);
});

universal.route("/agents", agentsRouter);
universal.route("/active-work", activeWorkRouter);
universal.route("/workspace", workspaceRouter);
universal.route("/terminal", terminalRouter);
universal.route("/git", gitRouter);
universal.route("/search", searchRouter);
universal.route("/fs", filesRouter);
universal.route("/capabilities", capabilitiesRouter);
universal.route("/observability", observabilityRouter);
universal.route("/artifacts", artifactsRouter);
universal.get("/mcp-info", async (c) => {
  const daemon = getActiveDaemonClient();
  if (daemon) {
    return daemon.proxyUniversalRequest("/daemon/universal/mcp-info", c.req.raw);
  }
  return json({
    ok: true,
    info: getMcpUiServerInfo(),
    health: getStudioMcpHealthSnapshot(),
  });
});
universal.get("/daemon", async () => {
  const daemon = getActiveDaemonClient();
  if (!daemon) {
    return json({ ok: true, mode: "local" as const, pid: process.pid });
  }
  const health = await daemon.health();
  return json({
    ok: true,
    mode: "daemon" as const,
    baseUrl: daemon.baseUrl,
    descriptor: daemon.descriptor,
    healthy: Boolean(health),
    health,
  });
});

universal.notFound((c) =>
  json({ ok: false, error: `Unknown universal route ${c.req.method} ${new URL(c.req.url).pathname}` }, 404),
);

universal.onError((err) => {
  console.error("[Universal] route error:", err);
  return json({ ok: false, error: err?.message || "universal gateway error" }, 500);
});

function withCors(res: Response, req: Request): Response {
  for (const [k, v] of Object.entries(corsHeaders(req))) res.headers.set(k, v);
  return res;
}

export async function handleUniversal(req: Request): Promise<Response | null> {
  if (!new URL(req.url).pathname.startsWith("/api/universal")) return null;
  const res = await universal.fetch(req);
  return withCors(res, req);
}
