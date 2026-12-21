/**
 * /api/universal/capabilities — HTTP projection of Durable `CapabilitiesDoc`
 * and live `studio-ui` MCP server health.
 */
import { Hono } from "hono";
import { z } from "zod";
import { json, jsonBody } from "./shared";
import { startStudioCore } from "../../studio-core";
import { getStudioMcpHealthSnapshot } from "../../runtime/mcp-health";
import {
  getMcpUiServerInfo,
  setStudioSkillEnabled,
  setStudioToolEnabled,
} from "../mcp-ui-server";
import { STUDIO_UI_TOOLS, getStudioToolDescriptor } from "../studio-tools";
import { listStudioSkills } from "../studio-skills";
import {
  inspectProjectExtensions,
  setProjectExtensionEnabled,
  setProjectMcpTrust,
} from "../project-extensions";

export const capabilitiesRouter = new Hono();

capabilitiesRouter.get("/", async (c) => {
  const core = await startStudioCore();
  const agentId = c.req.query("agentId") || undefined;
  const state = await core.kernel.getCapabilities();
  const server = getMcpUiServerInfo();

  let httpSupported = false;
  let stdioSupported = false;
  if (agentId && core.runtimeManager.hasRuntime(agentId)) {
    const rt = core.runtimeManager.getRuntime(agentId);
    httpSupported = rt.capabilities.mcpHttp;
    const rawCaps = rt.status().agentCapabilities as
      | { mcpCapabilities?: { http?: boolean; stdio?: boolean } }
      | null;
    if (rawCaps?.mcpCapabilities?.http) httpSupported = true;
    if (rawCaps?.mcpCapabilities?.stdio) stdioSupported = true;
  }

  const tools = STUDIO_UI_TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    summary: tool.summary,
    enabled: state.tools[tool.name] !== false,
  }));

  const skills = listStudioSkills().map((skill) => ({
    name: skill.name,
    title: skill.title,
    description: skill.description,
    enabled: state.skills[skill.name] !== false,
  }));

  return json({
    ok: true,
    mcp: {
      server: server
        ? { name: server.name, url: server.url, port: server.port, running: true }
        : null,
      health: getStudioMcpHealthSnapshot(),
      agentSupports: { http: httpSupported, stdio: stdioSupported },
      tools,
    },
    skills,
  });
});

const toggleBody = z.looseObject({ name: z.string().min(1), enabled: z.boolean() });

capabilitiesRouter.post("/tool", jsonBody(toggleBody), async (c) => {
  const body = c.get("body");
  const name = body.name.trim();
  if (!getStudioToolDescriptor(name)) {
    return json({ ok: false, error: `Unknown studio-ui tool: ${name}` }, 404);
  }
  const core = await startStudioCore();
  await core.kernel.setCapabilityEnabled("tools", name, body.enabled);
  setStudioToolEnabled(name, body.enabled);
  return json({ ok: true, name, enabled: body.enabled });
});

capabilitiesRouter.post("/skill", jsonBody(toggleBody), async (c) => {
  const body = c.get("body");
  const name = body.name.trim();
  if (!listStudioSkills().some((skill) => skill.name === name)) {
    return json({ ok: false, error: `Unknown studio skill: ${name}` }, 404);
  }
  const core = await startStudioCore();
  await core.kernel.setCapabilityEnabled("skills", name, body.enabled);
  setStudioSkillEnabled(name, body.enabled);
  return json({ ok: true, name, enabled: body.enabled });
});

capabilitiesRouter.get("/project", (c) => {
  const cwd = (c.req.query("cwd") || "").trim();
  if (!cwd) {
    return json({ ok: false, error: "cwd 不能为空" }, 400);
  }
  const project = inspectProjectExtensions(cwd);
  if (!project) {
    return json({ ok: false, error: "无效的工作区目录" }, 400);
  }
  return json({ ok: true, project });
});

const projectTrustBody = z.object({
  cwd: z.string().min(1),
  trusted: z.boolean(),
  fingerprint: z.string().optional(),
});

capabilitiesRouter.post("/project/trust", jsonBody(projectTrustBody), async (c) => {
  const body = c.get("body") as z.infer<typeof projectTrustBody>;
  try {
    const project = setProjectMcpTrust(body.cwd, body.trusted, body.fingerprint);
    const core = await startStudioCore();
    const detachedSessions = await core.runtimeManager.detachIdleSessionsForWorkspace(project.cwd);
    return json({ ok: true, project, detachedSessions });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

const projectToggleBody = z.object({
  cwd: z.string().min(1),
  kind: z.enum(["server", "skill", "plugin"]),
  name: z.string().min(1),
  enabled: z.boolean(),
});

capabilitiesRouter.post("/project/toggle", jsonBody(projectToggleBody), async (c) => {
  const body = c.get("body") as z.infer<typeof projectToggleBody>;
  try {
    const project = setProjectExtensionEnabled(body.cwd, body.kind, body.name, body.enabled);
    let detachedSessions = 0;
    if (body.kind === "server" || body.kind === "plugin") {
      const core = await startStudioCore();
      detachedSessions = await core.runtimeManager.detachIdleSessionsForWorkspace(project.cwd);
    }
    return json({ ok: true, project, detachedSessions });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});
