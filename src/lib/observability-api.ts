import { apiFetch } from "@/lib/gateway-auth";
import type {
  ObservabilityOverview,
  ObservabilityTraceQuery,
  ObservabilityTraceSummary,
  ObservabilityTraceView,
} from "../../shared/observability";

async function readJson<T>(res: Response, fallback: string): Promise<T> {
  const data = (await res.json().catch(() => null)) as
    | ({ ok?: boolean; error?: string } & Partial<T>)
    | null;
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `${fallback} (HTTP ${res.status})`);
  }
  return data as T;
}

export async function getObservabilityOverview(
  windowMs: number,
): Promise<ObservabilityOverview> {
  const res = await apiFetch(
    `/api/universal/observability/overview?windowMs=${encodeURIComponent(String(windowMs))}`,
  );
  const data = await readJson<{ overview: ObservabilityOverview }>(
    res,
    "读取运维总览失败",
  );
  return data.overview;
}

export async function getObservabilityTraces(
  query: ObservabilityTraceQuery = {},
): Promise<ObservabilityTraceSummary[]> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.errors) params.set("errors", "1");
  if (query.windowMs !== undefined) params.set("windowMs", String(query.windowMs));
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  const res = await apiFetch(`/api/universal/observability/traces${suffix}`);
  const data = await readJson<{ traces: ObservabilityTraceSummary[] }>(
    res,
    "读取 Trace 列表失败",
  );
  return data.traces;
}

export async function getObservabilityTrace(
  traceId: string,
): Promise<ObservabilityTraceView> {
  const res = await apiFetch(
    `/api/universal/observability/traces/${encodeURIComponent(traceId)}`,
  );
  const data = await readJson<{ trace: ObservabilityTraceView }>(
    res,
    "读取 Trace 详情失败",
  );
  return data.trace;
}
