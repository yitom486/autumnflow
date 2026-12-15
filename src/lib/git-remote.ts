import { apiFetch } from "@/lib/gateway-auth";
import type { GitRemoteOperation, GitRemoteResult, GitRemoteState } from "../../shared/git-remote";

const endpoint = "/api/universal/git/remote";
export async function gitRemote(cwd: string, remote: string): Promise<GitRemoteState> {
  const response = await apiFetch(endpoint + "?" + new URLSearchParams({ cwd, remote }));
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error || "无法加载远程状态");
  return data;
}

export async function gitRemoteOperation(
  cwd: string,
  state: GitRemoteState,
  operation: GitRemoteOperation,
): Promise<GitRemoteResult> {
  const body =
    operation.action === "add"
      ? { cwd, action: "add", remote: operation.name, url: operation.url }
      : { cwd, remote: state.remote, version: state.version, ...operation };
  const response = await apiFetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error || "远程操作失败");
  return data;
}
