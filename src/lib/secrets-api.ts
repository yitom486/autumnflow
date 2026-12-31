/**
 * Frontend HTTP client for AutumnFlow's Encrypted Secrets & Private Key Vault.
 * Secret values are strictly write-only; read calls only receive masked metadata.
 */
import type {
  PrivateKeyProfileSummary,
  SecretSummary,
  SecretsVaultSnapshot,
  UpsertPrivateKeyInput,
  UpsertSecretInput,
} from "../../shared/secrets-vault";
import { apiFetch } from "./gateway-auth";

async function parseJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
  if (!res.ok || body.ok === false) {
    throw new Error(body.error || `请求失败（HTTP ${res.status}）`);
  }
  return body;
}

export async function fetchSecretsVault(cwd?: string | null): Promise<SecretsVaultSnapshot> {
  const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  const res = await apiFetch(`/api/universal/secrets${q}`);
  const data = await parseJson<SecretsVaultSnapshot>(res);
  return {
    secrets: data.secrets ?? [],
    privateKeys: data.privateKeys ?? [],
    vaultPath: data.vaultPath ?? "",
    encryption: data.encryption ?? "aes-256-gcm",
  };
}

export async function saveVaultSecret(input: UpsertSecretInput): Promise<SecretSummary> {
  const res = await apiFetch("/api/universal/secrets", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await parseJson<{ secret: SecretSummary }>(res);
  return data.secret;
}

export async function removeVaultSecret(id: string): Promise<boolean> {
  const res = await apiFetch(`/api/universal/secrets/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  const data = await parseJson<{ removed: boolean }>(res);
  return Boolean(data.removed);
}

export async function saveVaultPrivateKey(
  input: UpsertPrivateKeyInput,
  activeWorkspaceCwd?: string | null,
): Promise<PrivateKeyProfileSummary> {
  const res = await apiFetch("/api/universal/secrets/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...input, activeWorkspaceCwd: activeWorkspaceCwd ?? null }),
  });
  const data = await parseJson<{ privateKey: PrivateKeyProfileSummary }>(res);
  return data.privateKey;
}

export async function removeVaultPrivateKey(id: string): Promise<boolean> {
  const res = await apiFetch(`/api/universal/secrets/keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  const data = await parseJson<{ removed: boolean }>(res);
  return Boolean(data.removed);
}

export async function fixVaultPrivateKeyPermissions(
  id: string,
  cwd?: string | null,
): Promise<PrivateKeyProfileSummary> {
  const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
  const res = await apiFetch(`/api/universal/secrets/keys/${encodeURIComponent(id)}/chmod${q}`, {
    method: "POST",
  });
  const data = await parseJson<{ privateKey: PrivateKeyProfileSummary }>(res);
  return data.privateKey;
}
