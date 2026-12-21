/**
 * Lightweight Node.js `http.Server` adapter for `@modelcontextprotocol/server` v2.
 *
 * Replaces `@modelcontextprotocol/node` (which only re-wrapped these three helpers
 * while pinning `hono: ^4.11.4` for legacy peer-dependency reasons), allowing
 * AutumnFlow to run cleanly on a single Hono v5 + MCP SDK 2.6.0 dependency tree.
 */
import type http from "node:http";
import {
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  validateHostHeader,
  validateOriginHeader,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";

export type NodeGuard = (req: http.IncomingMessage, res: http.ServerResponse) => boolean;

function writeForbiddenJsonRpc(res: http.ServerResponse, message: string): void {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
  );
}

export function localhostHostValidation(): NodeGuard {
  const allowed = localhostAllowedHostnames();
  return (req, res) => {
    const result = validateHostHeader(req.headers.host, allowed);
    if (result.ok) return true;
    writeForbiddenJsonRpc(res, result.message);
    return false;
  };
}

export function localhostOriginValidation(): NodeGuard {
  const allowed = localhostAllowedOrigins();
  return (req, res) => {
    const result = validateOriginHeader(req.headers.origin, allowed);
    if (result.ok) return true;
    writeForbiddenJsonRpc(res, result.message);
    return false;
  };
}

class RequestBodyTooLargeError extends Error {
  readonly status = 413;
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum size of ${maxBytes} bytes`);
    this.name = "RequestBodyTooLargeError";
  }
}

function singleHeaderValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function echoableRequestId(body: unknown): string | number | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const rec = body as { method?: unknown; id?: unknown };
  if (typeof rec.method !== "string") return null;
  return typeof rec.id === "string" || typeof rec.id === "number" ? rec.id : null;
}

async function toWebRequest(
  req: http.IncomingMessage,
  parsedBody: unknown,
  opts: { signal: AbortSignal; maxRequestBodySize: number },
): Promise<Request> {
  const method = (req.method ?? "GET").toUpperCase();
  const authority =
    singleHeaderValue(req.headers.host) ??
    singleHeaderValue(req.headers[":authority"]) ??
    "localhost";
  const url = `http://${authority}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(":")) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }

  let body: string | undefined;
  if (method !== "GET" && method !== "HEAD") {
    if (parsedBody === undefined) {
      const contentLen = Number(singleHeaderValue(req.headers["content-length"]));
      if (Number.isFinite(contentLen) && contentLen > opts.maxRequestBodySize) {
        throw new RequestBodyTooLargeError(opts.maxRequestBodySize);
      }
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let collected = "";
      let received = 0;
      for await (const chunk of req) {
        const size = typeof chunk === "string" ? encoder.encode(chunk).byteLength : (chunk as Buffer).byteLength;
        received += size;
        if (received > opts.maxRequestBodySize) {
          throw new RequestBodyTooLargeError(opts.maxRequestBodySize);
        }
        collected += typeof chunk === "string" ? chunk : decoder.decode(chunk as Buffer, { stream: true });
      }
      collected += decoder.decode();
      if (collected.length > 0) body = collected;
    } else {
      const serialized = JSON.stringify(parsedBody);
      headers.delete("content-encoding");
      headers.delete("transfer-encoding");
      if (serialized === undefined) {
        headers.delete("content-length");
      } else {
        body = serialized;
        headers.set("content-length", String(new TextEncoder().encode(serialized).byteLength));
      }
    }
  }

  return new Request(url, {
    method,
    headers,
    signal: opts.signal,
    ...(body !== undefined ? { body } : {}),
  });
}

export interface NodeMcpHandlerOptions {
  onerror?: (error: Error) => void;
  maxRequestBodySize?: number;
}

export type NodeMcpHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parsedBody?: unknown,
) => Promise<void>;

export function toNodeHandler(
  handler: McpHttpHandler,
  opts?: NodeMcpHandlerOptions,
): NodeMcpHandler {
  const maxRequestBodySize = opts?.maxRequestBodySize ?? DEFAULT_MAX_REQUEST_BODY_SIZE;

  return async (req, res, parsedBody) => {
    const bodyArg = typeof parsedBody === "function" ? undefined : parsedBody;
    let finished = false;
    const abort = new AbortController();
    res.on("close", () => {
      if (!finished) abort.abort();
    });
    if (res.destroyed) abort.abort();

    let response: Response;
    try {
      const request = await toWebRequest(req, bodyArg, {
        signal: abort.signal,
        maxRequestBodySize,
      });
      response = await handler.fetch(
        request,
        bodyArg !== undefined ? { parsedBody: bodyArg } : undefined,
      );
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        response = Response.json(
          {
            jsonrpc: "2.0",
            error: { code: -32000, message: error.message },
            id: null,
          },
          { status: 413, headers: { connection: "close" } },
        );
      } else {
        try {
          opts?.onerror?.(error instanceof Error ? error : new Error(String(error)));
        } catch {}
        response = Response.json(
          {
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: echoableRequestId(bodyArg),
          },
          { status: 500 },
        );
      }
    }

    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      outHeaders[name] = value;
    });
    res.writeHead(response.status, outHeaders);

    if (response.body === null) {
      finished = true;
      res.end();
      return;
    }

    let drainResolve: (() => void) | undefined;
    const releaseDrain = () => {
      drainResolve?.();
      drainResolve = undefined;
    };
    res.on("drain", releaseDrain);
    const closed = new Promise<void>((resolve) => {
      abort.signal.addEventListener("abort", () => resolve(), { once: true });
    });

    try {
      const reader = response.body.getReader();
      while (!abort.signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && res.write(value) === false) {
          await Promise.race([
            new Promise<void>((resolve) => {
              drainResolve = resolve;
            }),
            closed,
          ]);
        }
      }
      await reader.cancel().catch(() => {});
    } catch {
      // Client disconnected mid-stream
    } finally {
      res.off("drain", releaseDrain);
    }

    finished = true;
    if (!res.writableEnded) res.end();
  };
}
