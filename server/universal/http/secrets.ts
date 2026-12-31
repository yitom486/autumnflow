/**
 * HTTP routes for the Encrypted Secrets & Private Key Vault (`/api/universal/secrets`).
 *
 * Security invariant: GET endpoints return masked metadata ONLY; raw secret
 * values are strictly write-only and never echoed back over HTTP.
 */
import { Hono } from "hono";
import type { UpsertPrivateKeyInput, UpsertSecretInput } from "../../../shared/secrets-vault";
import {
  deleteVaultPrivateKey,
  deleteVaultSecret,
  fixPrivateKeyFilePermissions,
  getSecretsVaultSnapshot,
  redactVaultSecrets,
  upsertVaultPrivateKey,
  upsertVaultSecret,
} from "../secrets-vault";
import { json } from "./shared";

export const secretsRouter = new Hono();

secretsRouter.get("/", (c) => {
  const cwd = c.req.query("cwd") || null;
  const snapshot = getSecretsVaultSnapshot({ activeWorkspaceCwd: cwd });
  return json({ ok: true, ...snapshot });
});

secretsRouter.post("/", async (c) => {
  try {
    const body = (await c.req.json()) as Partial<UpsertSecretInput>;
    const saved = upsertVaultSecret({
      id: typeof body.id === "string" ? body.id : undefined,
      name: typeof body.name === "string" ? body.name : "",
      label: typeof body.label === "string" ? body.label : undefined,
      category: body.category ?? "api_key",
      value: typeof body.value === "string" ? body.value : undefined,
      scope: body.scope ?? "global",
      workspaceCwd: typeof body.workspaceCwd === "string" ? body.workspaceCwd : null,
      description: typeof body.description === "string" ? body.description : null,
    });
    return json({ ok: true, secret: saved });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

secretsRouter.delete("/:id", (c) => {
  const id = c.req.param("id");
  const removed = deleteVaultSecret(id);
  return json({ ok: true, removed });
});

secretsRouter.post("/keys", async (c) => {
  try {
    const body = (await c.req.json()) as Partial<UpsertPrivateKeyInput> & {
      activeWorkspaceCwd?: string | null;
    };
    const saved = upsertVaultPrivateKey(
      {
        id: typeof body.id === "string" ? body.id : undefined,
        name: typeof body.name === "string" ? body.name : "",
        label: typeof body.label === "string" ? body.label : undefined,
        kind: body.kind ?? "ssh_key",
        accessLevel: body.accessLevel ?? "readonly",
        filePath: typeof body.filePath === "string" ? body.filePath : "",
        hostAlias: typeof body.hostAlias === "string" ? body.hostAlias : null,
        username: typeof body.username === "string" ? body.username : null,
        scope: body.scope ?? "global",
        workspaceCwd: typeof body.workspaceCwd === "string" ? body.workspaceCwd : null,
        requiresElevationConfirm:
          typeof body.requiresElevationConfirm === "boolean"
            ? body.requiresElevationConfirm
            : undefined,
        note: typeof body.note === "string" ? body.note : null,
      },
      { activeWorkspaceCwd: body.activeWorkspaceCwd ?? null },
    );
    return json({ ok: true, privateKey: saved });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

secretsRouter.delete("/keys/:id", (c) => {
  const id = c.req.param("id");
  const removed = deleteVaultPrivateKey(id);
  return json({ ok: true, removed });
});

secretsRouter.post("/keys/:id/chmod", (c) => {
  try {
    const id = c.req.param("id");
    const cwd = c.req.query("cwd") || null;
    const updated = fixPrivateKeyFilePermissions(id, { activeWorkspaceCwd: cwd });
    if (!updated) {
      return json({ ok: false, error: "未找到对应的私钥映射" }, 404);
    }
    return json({ ok: true, privateKey: updated });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

secretsRouter.post("/redact-test", async (c) => {
  try {
    const body = (await c.req.json()) as { sample?: unknown };
    const sample = typeof body.sample === "string" ? body.sample : "";
    const result = redactVaultSecrets(sample);
    return json({ ok: true, redacted: result.text, matchedNames: result.matchedNames });
  } catch (err) {
    return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
  }
});
