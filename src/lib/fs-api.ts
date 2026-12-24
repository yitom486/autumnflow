/** 工作台文件接口（/api/universal/fs/*），与网关其余接口一样走令牌鉴权。 */
import { reportError } from "@/lib/error-bus";
import { apiFetch } from "@/lib/gateway-auth";

const BASE = "/api/universal/fs";

export interface FsEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "other";
  symlink?: boolean;
  /** True when matched by `.gitignore` (or `node_modules` / VCS metadata). */
  ignored?: boolean;
}
export interface FsFile {
  path: string;
  text: string;
  size: number;
  mtimeMs: number;
}
export interface FsRawFile {
  blob: Blob;
  mimeType: string;
  size: number;
  mtimeMs: number | null;
}
export interface FsStatResult {
  path: string;
  size: number;
  mtimeMs: number;
  binary: boolean;
  mimeType: string;
  maxLargeSize: number;
}
export interface FsChunkResult {
  path: string;
  text: string;
  startOffset: number;
  endOffset: number;
  size: number;
  mtimeMs: number;
  hasPrev: boolean;
  hasNext: boolean;
  binary: boolean;
}
export interface FsSearchFileMatch {
  offset: number;
  snippet: string;
}
export interface FsSearchFileResult {
  path: string;
  matches: FsSearchFileMatch[];
  scannedBytes: number;
  totalBytes: number;
  truncated: boolean;
  nextOffset: number | null;
}
export class FsApiError extends Error {
  constructor(public status: number, message: string, public data: unknown = {}) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(url, init);
  let data: unknown = {};
  try {
    data = await res.json();
  } catch {}
  const record = data !== null && typeof data === "object" ? (data as { ok?: unknown; error?: unknown }) : undefined;
  if (!res.ok || record?.ok === false) {
    const message = typeof record?.error === "string" && record.error ? record.error : `HTTP ${res.status}`;
    throw new FsApiError(res.status, message, data);
  }
  return data as T;
}
const post = <T,>(p: string, body: unknown) =>
  call<T>(`${BASE}${p}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export interface FsListResult {
  entries: FsEntry[];
  /** 该目录实际有多少条目（可能被截断）。 */
  total?: number;
  truncated?: boolean;
}

/** 列一层目录。默认返回被 .gitignore 忽略的条目（带 ignored=true 置灰）；hideIgnored=true 可过滤忽略项，hidden=true 连 .git 一并返回。 */
export const fsList = (
  cwd: string,
  dir = "",
  opts: { hidden?: boolean; hideIgnored?: boolean } = {},
) =>
  call<FsListResult>(
    `${BASE}/list?${new URLSearchParams({
      cwd,
      dir,
      ...(opts.hidden ? { hidden: "1" } : {}),
      ...(opts.hideIgnored ? { hideIgnored: "1" } : {}),
    })}`
  );
export const fsRead = (cwd: string, path: string) => call<FsFile>(`${BASE}/read?${new URLSearchParams({ cwd, path })}`);
export const fsStat = (cwd: string, path: string) => call<FsStatResult>(`${BASE}/stat?${new URLSearchParams({ cwd, path })}`);
export const fsReadChunk = (
  cwd: string,
  path: string,
  opts: { offset?: number; length?: number; alignLines?: boolean } = {},
) =>
  call<FsChunkResult>(
    `${BASE}/chunk?${new URLSearchParams({
      cwd,
      path,
      offset: String(Math.max(0, Math.floor(opts.offset ?? 0))),
      ...(opts.length ? { length: String(opts.length) } : {}),
      ...(opts.alignLines === false ? { alignLines: "0" } : {}),
    })}`,
  );
export const fsSearchFile = (
  cwd: string,
  path: string,
  query: string,
  opts: { offset?: number; limit?: number; caseSensitive?: boolean } = {},
) =>
  call<FsSearchFileResult>(
    `${BASE}/search-file?${new URLSearchParams({
      cwd,
      path,
      q: query,
      ...(opts.offset ? { offset: String(opts.offset) } : {}),
      ...(opts.limit ? { limit: String(opts.limit) } : {}),
      ...(opts.caseSensitive ? { caseSensitive: "1" } : {}),
    })}`,
  );

const mountCache = new Map<string, Promise<string>>();
/** 为工作区申请只读流式预览挂载令牌（同工作区内存复用）。 */
export function fsMount(cwd: string): Promise<string> {
  const existing = mountCache.get(cwd);
  if (existing) return existing;
  const req = post<{ mountToken: string }>("/mount", { cwd })
    .then((r) => r.mountToken)
    .catch((err) => {
      mountCache.delete(cwd);
      throw err;
    });
  mountCache.set(cwd, req);
  return req;
}

function encodeRelSegments(relPath: string): string {
  return relPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
}

/** 构造 2GB 零缓冲原生流式 / HTTP Range 预览 URL（支持相对资源解析）。 */
export function fsPreviewUrl(mountToken: string, relPath: string): string {
  return `${BASE}/preview/${mountToken}/${encodeRelSegments(relPath)}`;
}

/** 构造 100MB~2GB 超大 HTML 分段极速预览 URL（保留原 head CSS + base 相对资源）。 */
export function fsHtmlSliceUrl(
  mountToken: string,
  relPath: string,
  offset = 0,
  length = 262_144,
): string {
  const params = new URLSearchParams({
    offset: String(Math.max(0, Math.floor(offset))),
    length: String(length),
  });
  return `${BASE}/preview-slice/${mountToken}/${encodeRelSegments(relPath)}?${params.toString()}`;
}

export async function fsReadRaw(cwd: string, path: string, opts: { inlineMax?: number } = {}): Promise<FsRawFile> {
  const params = new URLSearchParams({
    cwd,
    path,
    ...(opts.inlineMax ? { inlineMax: String(opts.inlineMax) } : {}),
  });
  const res = await apiFetch(`${BASE}/raw?${params.toString()}`);
  if (!res.ok) {
    let data: unknown = {};
    try {
      data = await res.json();
    } catch {}
    const record = data !== null && typeof data === "object" ? (data as { error?: unknown }) : undefined;
    const message = typeof record?.error === "string" && record.error ? record.error : `HTTP ${res.status}`;
    throw new FsApiError(res.status, message, data);
  }
  const blob = await res.blob();
  const mimeType = res.headers.get("content-type") || blob.type || "application/octet-stream";
  const rawSize = Number(res.headers.get("x-file-size"));
  const rawMtime = Number(res.headers.get("x-file-mtime"));
  return {
    blob,
    mimeType,
    size: Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : blob.size,
    mtimeMs: Number.isFinite(rawMtime) && rawMtime > 0 ? rawMtime : null,
  };
}
export const fsWrite = (cwd: string, path: string, text: string, baseMtimeMs: number | null, force = false) =>
  post<{ path: string; size: number; mtimeMs: number }>("/write", { cwd, path, text, baseMtimeMs, force });
export const fsCreate = (cwd: string, path: string, type: "file" | "dir") => post("/create", { cwd, path, type });
export const fsRename = (cwd: string, from: string, to: string) => post("/rename", { cwd, from, to });
export const fsDelete = (cwd: string, path: string) => post<{ trashed: string }>("/delete", { cwd, path });

export type FsWatchEvent = { type: string; path: string };

export interface FsWatchOptions {
  /** Called when the watch endpoint rejects permanently (e.g. 400/403/404 missing or forbidden cwd). */
  onFatalError?: (err: FsApiError) => void;
  /** Initial reconnect delay for transient disconnects (default 2000ms). */
  initialRetryMs?: number;
  /** Maximum exponential backoff delay for transient disconnects (default 30000ms). */
  maxRetryMs?: number;
}

const NON_RETRYABLE_WATCH_STATUSES = new Set([400, 401, 403, 404]);

/**
 * SSE 监听；返回取消函数。
 * - 目录不存在/非法/无权限（400/401/403/404）直接终止监听并透出真实错误，禁止死循环重试；
 * - 临时断线采用指数退避（2s -> 30s），单次断线周期只报一次错避免弹窗风暴。
 */
export function fsWatch(
  cwd: string,
  onBatch: (events: FsWatchEvent[]) => void,
  options: FsWatchOptions = {},
): () => void {
  let stopped = false;
  let ctrl: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const initialDelay = Math.max(200, options.initialRetryMs ?? 2000);
  const maxDelay = Math.max(initialDelay, options.maxRetryMs ?? 30_000);
  let retryDelay = initialDelay;
  let reportedTransientDisconnect = false;

  const waitRetry = (ms: number) =>
    new Promise<void>((resolve) => {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        resolve();
      }, ms);
    });

  const run = async () => {
    while (!stopped) {
      ctrl = new AbortController();
      try {
        const res = await apiFetch(`${BASE}/watch?${new URLSearchParams({ cwd })}`, { signal: ctrl.signal });
        if (!res.ok) {
          let data: unknown = {};
          try {
            data = await res.json();
          } catch {
            // Non-JSON error body falls back to HTTP status.
          }
          const record =
            data !== null && typeof data === "object" ? (data as { error?: unknown }) : undefined;
          const message =
            typeof record?.error === "string" && record.error.trim()
              ? record.error.trim()
              : `watch HTTP ${res.status}`;
          const apiErr = new FsApiError(res.status, message, data);
          if (NON_RETRYABLE_WATCH_STATUSES.has(res.status)) {
            stopped = true;
            if (options.onFatalError) {
              options.onFatalError(apiErr);
            } else {
              reportError("文件监听已停止", apiErr);
            }
            return;
          }
          throw apiErr;
        }
        if (!res.body) throw new Error(`watch HTTP ${res.status}`);
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n\n")) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const line = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            try {
              const msg = JSON.parse(line.slice(6));
              if (msg.type === "ready" || msg.type === "batch" || msg.type === "ping") {
                retryDelay = initialDelay;
                reportedTransientDisconnect = false;
              }
              if (msg.type === "batch" && !stopped) onBatch(msg.events);
              if (msg.type === "error") reportError("文件监听", new Error(msg.error));
            } catch (error) {
              reportError("文件监听事件", error);
            }
          }
        }
      } catch (err) {
        if (stopped) return;
        if (!reportedTransientDisconnect) {
          reportedTransientDisconnect = true;
          reportError("文件监听断开，稍后重连", err);
        }
      }
      if (!stopped) {
        await waitRetry(retryDelay);
        retryDelay = Math.min(maxDelay, retryDelay * 2);
      }
    }
  };
  void run();
  return () => {
    stopped = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    ctrl?.abort();
  };
}

/** 两段文本的“新增/修改行”（新文本的 1-based 行号），用于 AI 改动高亮。简单 LCS，超大文件退化为整段比较。 */
export function changedLines(oldText: string, newText: string): number[] {
  const a = oldText.replace(/\r\n/g, "\n").split("\n");
  const b = newText.replace(/\r\n/g, "\n").split("\n");
  if (a.length * b.length > 4_000_000) {
    const out: number[] = [];
    for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) out.push(i + 1);
    return out;
  }
  // 去掉公共前后缀后做 LCS
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1, endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const A = a.slice(start, endA + 1), B = b.slice(start, endB + 1);
  const dp: Uint32Array[] = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--)
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: number[] = [];
  let i = 0, j = 0;
  while (j < B.length) {
    if (i < A.length && A[i] === B[j]) { i++; j++; }
    else if (i < A.length && dp[i + 1][j] >= dp[i][j + 1]) i++;
    else { out.push(start + j + 1); j++; }
  }
  return out;
}
