import type { PermissionRule, UpsertPermissionRuleInput } from "../../shared/permission-rules";
import { apiFetch } from "./gateway-auth";

async function parseJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
  if (!res.ok || body.ok === false) {
    throw new Error(body.error || `请求失败（HTTP ${res.status}）`);
  }
  return body;
}

export async function fetchPermissionRules(): Promise<PermissionRule[]> {
  const res = await apiFetch("/api/universal/permission-rules");
  const data = await parseJson<{ rules: PermissionRule[] }>(res);
  return data.rules ?? [];
}

export async function savePermissionRule(
  input: UpsertPermissionRuleInput,
): Promise<PermissionRule> {
  const res = await apiFetch("/api/universal/permission-rules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const data = await parseJson<{ rule: PermissionRule }>(res);
  return data.rule;
}

export async function setPermissionRuleEnabled(
  id: string,
  enabled: boolean,
): Promise<PermissionRule> {
  const res = await apiFetch(`/api/universal/permission-rules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  const data = await parseJson<{ rule: PermissionRule }>(res);
  return data.rule;
}

export async function removePermissionRule(id: string): Promise<boolean> {
  const res = await apiFetch(`/api/universal/permission-rules/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
  const data = await parseJson<{ removed: boolean }>(res);
  return Boolean(data.removed);
}
