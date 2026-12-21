/**
 * Thin HTTP utility routes for agents that sit outside the Chord WebSocket link:
 * - `GET /api/universal/agents` (gateway token auth verification + runtime snapshot)
 * - `GET/POST /api/universal/agents/:agentId/credentials` (DeepSeek `$DSH_HOME/.env`)
 * - `POST/DELETE /api/universal/agents/:agentId/authenticate/terminal/:ptyId`
 * - `GET /api/universal/agents/:agentId/terminal/:terminalId` (terminal output inspect)
 */
import { Hono } from "hono";
import { z } from "zod";
import { startStudioCore } from "../../studio-core";
import { gatewayError, json, jsonBody } from "./shared";
import { readDeepseekCredentialState, saveDeepseekApiKey } from "../runtimes/deepseek-credentials";
import type { SignInMode } from "../../../shared/agent-accounts";

export const agentsRouter = new Hono();

agentsRouter.get("/", async () => {
  const core = await startStudioCore();
  const agents = core.runtimeManager.listRuntimes();
  return json({ ok: true, agents });
});

agentsRouter.get("/:agentId/terminal/:terminalId", async (c) => {
  try {
    const core = await startStudioCore();
    const sessionId = c.req.query("sessionId") || "";
    const result = core.runtimeManager.terminalDisplayOutput(
      c.req.param("agentId"),
      sessionId,
      c.req.param("terminalId"),
    );
    return json({ ok: true, result });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.post("/:agentId/authenticate/terminal/:ptyId/finish", async (c) => {
  try {
    const core = await startStudioCore();
    const status = await core.runtimeManager
      .getRuntime(c.req.param("agentId"))
      .finishTerminalAuth(c.req.param("ptyId"));
    return json({ ok: true, status });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.delete("/:agentId/authenticate/terminal/:ptyId", async (c) => {
  try {
    const core = await startStudioCore();
    core.runtimeManager
      .getRuntime(c.req.param("agentId"))
      .cancelTerminalAuth(c.req.param("ptyId"));
    return json({ ok: true });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.get("/:agentId/credentials", (c) => {
  const agentId = c.req.param("agentId");
  if (agentId !== "deepseek") {
    return json({ ok: false, error: "该智能体不支持在客户端配置凭据" }, 400);
  }
  try {
    return json({ ok: true, ...readDeepseekCredentialState() });
  } catch (err) {
    return json({ ok: false, error: (err as Error).message }, 500);
  }
});

const credentialsBody = z.looseObject({ apiKey: z.string().min(1).max(512) });

agentsRouter.post("/:agentId/credentials", jsonBody(credentialsBody), (c) => {
  const agentId = c.req.param("agentId");
  if (agentId !== "deepseek") {
    return json({ ok: false, error: "该智能体不支持在客户端配置凭据" }, 400);
  }
  const body = c.get("body") as { apiKey: string };
  try {
    const state = saveDeepseekApiKey(body.apiKey);
    return json({ ok: true, ...state, restartRequired: true });
  } catch (err) {
    return json({ ok: false, error: (err as Error).message }, 400);
  }
});

// ---------------------------------------------------------------------------
// Managed multi-account & structured host sign-in routes
// ---------------------------------------------------------------------------

agentsRouter.get("/:agentId/accounts", async (c) => {
  try {
    const core = await startStudioCore();
    const snapshot = core.runtimeManager.getAgentAccounts(c.req.param("agentId"));
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

const selectAccountBody = z.looseObject({
  accountId: z.string().min(1).max(120),
});

agentsRouter.post("/:agentId/accounts/select", jsonBody(selectAccountBody), async (c) => {
  try {
    const core = await startStudioCore();
    const body = c.get("body") as { accountId: string };
    const snapshot = await core.runtimeManager.selectAgentAccount(
      c.req.param("agentId"),
      body.accountId,
    );
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

const createAccountBody = z.looseObject({
  label: z.string().max(120).optional(),
});

agentsRouter.post("/:agentId/accounts/create", jsonBody(createAccountBody), async (c) => {
  try {
    const core = await startStudioCore();
    const body = c.get("body") as { label?: string };
    const snapshot = core.runtimeManager.createAgentAccount(c.req.param("agentId"), body.label);
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.post("/:agentId/accounts/save-current", jsonBody(createAccountBody), async (c) => {
  try {
    const core = await startStudioCore();
    const body = c.get("body") as { label?: string };
    const snapshot = core.runtimeManager.saveCurrentAgentAccount(
      c.req.param("agentId"),
      body.label,
    );
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.delete("/:agentId/accounts/:accountId", async (c) => {
  try {
    const core = await startStudioCore();
    const snapshot = await core.runtimeManager.deleteAgentAccount(
      c.req.param("agentId"),
      c.req.param("accountId"),
    );
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

const startSignInBody = z.looseObject({
  mode: z.enum(["oauth-callback", "browser", "device-code", "terminal"]).optional(),
  accountId: z.string().max(120).optional(),
  label: z.string().max(120).optional(),
});

agentsRouter.post("/:agentId/sign-in/start", jsonBody(startSignInBody), async (c) => {
  try {
    const core = await startStudioCore();
    const body = c.get("body") as { mode?: SignInMode; accountId?: string; label?: string };
    const result = core.runtimeManager.startAgentSignIn(c.req.param("agentId"), body);
    return json({ ok: true, ...result });
  } catch (err) {
    return gatewayError(err);
  }
});

const submitSignInCodeBody = z.looseObject({
  code: z.string().min(1).max(16_384),
});

agentsRouter.post("/:agentId/sign-in/:flowId/code", jsonBody(submitSignInCodeBody), async (c) => {
  try {
    const core = await startStudioCore();
    const body = c.get("body") as { code: string };
    const snapshot = core.runtimeManager.submitAgentSignInCode(
      c.req.param("agentId"),
      c.req.param("flowId"),
      body.code,
    );
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});

agentsRouter.post("/:agentId/sign-in/:flowId/cancel", async (c) => {
  try {
    const core = await startStudioCore();
    const snapshot = core.runtimeManager.cancelAgentSignIn(
      c.req.param("agentId"),
      c.req.param("flowId"),
    );
    return json({ ok: true, snapshot });
  } catch (err) {
    return gatewayError(err);
  }
});
