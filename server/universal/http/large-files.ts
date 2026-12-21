/**
 * 2GB Streaming, Chunked Reading, HTML-Slice Preview, and In-File Search Engine.
 *
 * Keeps Node/Electron RAM usage constant (~64KB–512KB per active request) even when
 * opening 100MB HTML archives or 2GB JSONL / JSON / Markdown / TXT / Video / PDF files.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const FS_LARGE_FILE_MAX = 2 * 1024 * 1024 * 1024; // 2 GB
export const DEFAULT_CHUNK_BYTES = 128 * 1024; // 128 KB
export const MAX_CHUNK_BYTES = 512 * 1024; // 512 KB
export const DEFAULT_HTML_SLICE_BYTES = 256 * 1024; // 256 KB
export const MAX_HTML_SLICE_BYTES = 1024 * 1024; // 1 MB

const MAX_MOUNTS = 64;
const mountTokenToRoot = new Map<string, string>();
const rootToMountToken = new Map<string, string>();

/** Issue or reuse a read-only opaque 256-bit preview mount token bound strictly to one validated workspace root. */
export function issuePreviewMount(root: string): string {
  const existing = rootToMountToken.get(root);
  if (existing && mountTokenToRoot.get(existing) === root) {
    // Refresh LRU position
    mountTokenToRoot.delete(existing);
    mountTokenToRoot.set(existing, root);
    return existing;
  }
  const token = crypto.randomBytes(32).toString("hex");
  mountTokenToRoot.set(token, root);
  rootToMountToken.set(root, token);
  while (mountTokenToRoot.size > MAX_MOUNTS) {
    const oldest = mountTokenToRoot.keys().next().value;
    if (!oldest) break;
    const oldRoot = mountTokenToRoot.get(oldest);
    mountTokenToRoot.delete(oldest);
    if (oldRoot && rootToMountToken.get(oldRoot) === oldest) {
      rootToMountToken.delete(oldRoot);
    }
  }
  return token;
}

export function resolvePreviewMount(token: string): string | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const root = mountTokenToRoot.get(token);
  if (!root) return null;
  mountTokenToRoot.delete(token);
  mountTokenToRoot.set(token, root);
  return root;
}

/** Check whether the first 8KB contains NUL bytes (fast binary heuristic). */
export async function sniffBinary(abs: string, size: number): Promise<boolean> {
  if (size === 0) return false;
  const fh = await fs.promises.open(abs, "r");
  try {
    const len = Math.min(8192, size);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await fh.close();
  }
}

/** Trim leading/trailing broken UTF-8 continuation bytes so multi-byte characters (e.g. CJK) are never garbled. */
export function trimUtf8Boundaries(
  buf: Buffer,
  atStartOfFile: boolean,
  atEndOfFile: boolean,
): { slice: Buffer; leadingTrimmed: number; trailingTrimmed: number } {
  let start = 0;
  let end = buf.length;

  if (!atStartOfFile) {
    while (start < end && start < 4 && (buf[start]! & 0xc0) === 0x80) {
      start += 1;
    }
  }

  if (!atEndOfFile && end > start) {
    // Scan back up to 3 bytes to see if the tail starts an incomplete multi-byte UTF-8 sequence.
    const scanStart = Math.max(start, end - 3);
    for (let i = end - 1; i >= scanStart; i--) {
      const b = buf[i]!;
      if ((b & 0x80) === 0) break; // ASCII ends cleanly
      if ((b & 0xc0) !== 0x80) {
        // Found a lead byte at index i
        const expectedLen =
          (b & 0xe0) === 0xc0 ? 2 : (b & 0xf0) === 0xe0 ? 3 : (b & 0xf8) === 0xf0 ? 4 : 1;
        if (end - i < expectedLen) {
          end = i;
        }
        break;
      }
    }
  }

  return {
    slice: buf.subarray(start, end),
    leadingTrimmed: start,
    trailingTrimmed: buf.length - end,
  };
}

export interface FileChunkResult {
  text: string;
  startOffset: number;
  endOffset: number;
  size: number;
  mtimeMs: number;
  hasPrev: boolean;
  hasNext: boolean;
  binary: boolean;
}

/** Read a UTF-8 aligned byte window from a file up to 2GB without loading the file into RAM. */
export async function readFileChunk(
  abs: string,
  st: fs.Stats,
  opts: { offset?: number; length?: number; alignLines?: boolean },
): Promise<FileChunkResult> {
  const size = st.size;
  const mtimeMs = Math.round(st.mtimeMs);
  const length = Math.max(4096, Math.min(opts.length ?? DEFAULT_CHUNK_BYTES, MAX_CHUNK_BYTES));
  const rawOffset = Math.max(0, Math.min(Math.floor(opts.offset ?? 0), Math.max(0, size - 1)));

  if (size === 0) {
    return {
      text: "",
      startOffset: 0,
      endOffset: 0,
      size: 0,
      mtimeMs,
      hasPrev: false,
      hasNext: false,
      binary: false,
    };
  }

  const fh = await fs.promises.open(abs, "r");
  try {
    const readLen = Math.min(length, size - rawOffset);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, rawOffset);
    const rawSlice = buf.subarray(0, bytesRead);

    if (rawOffset === 0 && rawSlice.subarray(0, Math.min(8000, bytesRead)).includes(0)) {
      return {
        text: "",
        startOffset: 0,
        endOffset: 0,
        size,
        mtimeMs,
        hasPrev: false,
        hasNext: false,
        binary: true,
      };
    }

    const atStart = rawOffset === 0;
    const atEnd = rawOffset + bytesRead >= size;
    const trimmed = trimUtf8Boundaries(rawSlice, atStart, atEnd);
    let inner = trimmed.slice;
    let startOffset = rawOffset + trimmed.leadingTrimmed;
    let endOffset = rawOffset + bytesRead - trimmed.trailingTrimmed;

    if (opts.alignLines !== false) {
      // Snap start past partial line if a newline exists near the beginning (keeps single-line JSON intact).
      if (!atStart && inner.length > 0) {
        const firstNl = inner.indexOf(0x0a);
        if (firstNl >= 0 && firstNl <= 4096 && firstNl + 1 < inner.length) {
          inner = inner.subarray(firstNl + 1);
          startOffset += firstNl + 1;
        }
      }
      // Snap end back to last newline if one exists near the tail.
      if (!atEnd && inner.length > 0) {
        const lastNl = inner.lastIndexOf(0x0a);
        if (lastNl > 0 && inner.length - lastNl <= 4096) {
          const drop = inner.length - (lastNl + 1);
          inner = inner.subarray(0, lastNl + 1);
          endOffset -= drop;
        }
      }
    }

    return {
      text: inner.toString("utf8"),
      startOffset,
      endOffset,
      size,
      mtimeMs,
      hasPrev: startOffset > 0,
      hasNext: endOffset < size,
      binary: false,
    };
  } finally {
    await fh.close();
  }
}

interface ParsedHtmlEnvelope {
  key: string;
  headInner: string;
  bodyOpenTag: string;
  bodyStartByte: number;
}

const htmlEnvelopeCache = new Map<string, ParsedHtmlEnvelope>();

async function readHtmlEnvelope(abs: string, st: fs.Stats): Promise<ParsedHtmlEnvelope> {
  const key = `${abs}:${Math.round(st.mtimeMs)}:${st.size}`;
  const hit = htmlEnvelopeCache.get(key);
  if (hit) return hit;

  const probeLen = Math.min(131_072, st.size);
  const fh = await fs.promises.open(abs, "r");
  let headStr = "";
  let probeBuf: Buffer;
  try {
    probeBuf = Buffer.allocUnsafe(probeLen);
    const { bytesRead } = await fh.read(probeBuf, 0, probeLen, 0);
    const trimmed = trimUtf8Boundaries(probeBuf.subarray(0, bytesRead), true, bytesRead >= st.size);
    headStr = trimmed.slice.toString("utf8");
  } finally {
    await fh.close();
  }

  let headInner = '<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" />';
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(headStr);
  if (headMatch && typeof headMatch[1] === "string") {
    headInner = headMatch[1];
  } else {
    // Capture any top-level <style> or <link rel="stylesheet"> tags even when <head> is omitted
    const styleTags = headStr.match(/<(?:style\b[^>]*>[\s\S]*?<\/style>|link\b[^>]*stylesheet[^>]*>)/gi);
    if (styleTags && styleTags.length > 0) {
      headInner = `${headInner}\n${styleTags.join("\n")}`;
    }
  }

  let bodyOpenTag = "<body>";
  let bodyStartByte = 0;
  const bodyMatch = /<body\b[^>]*>/i.exec(headStr);
  if (bodyMatch) {
    bodyOpenTag = bodyMatch[0];
    bodyStartByte = Buffer.byteLength(headStr.slice(0, bodyMatch.index + bodyMatch[0].length), "utf8");
  } else if (headMatch) {
    bodyStartByte = Buffer.byteLength(headStr.slice(0, headMatch.index + headMatch[0].length), "utf8");
  }

  const parsed: ParsedHtmlEnvelope = { key, headInner, bodyOpenTag, bodyStartByte };
  htmlEnvelopeCache.set(key, parsed);
  if (htmlEnvelopeCache.size > 24) {
    const oldest = htmlEnvelopeCache.keys().next().value;
    if (oldest) htmlEnvelopeCache.delete(oldest);
  }
  return parsed;
}

const BLOCK_CLOSE_RE = /<\/(?:div|article|section|tr|li|p|blockquote|figure|dd|dl|header|footer|main|aside|table|ul|ol)>/gi;

function snapHtmlStart(text: string): number {
  const windowStr = text.slice(0, Math.min(text.length, 24_576));
  BLOCK_CLOSE_RE.lastIndex = 0;
  const m = BLOCK_CLOSE_RE.exec(windowStr);
  if (m) return m.index + m[0].length;
  const nl = windowStr.indexOf("\n");
  if (nl >= 0 && nl < 4096) return nl + 1;
  return 0;
}

function snapHtmlEnd(text: string): number {
  const tailStart = Math.max(0, text.length - 24_576);
  const tail = text.slice(tailStart);
  BLOCK_CLOSE_RE.lastIndex = 0;
  let lastEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = BLOCK_CLOSE_RE.exec(tail)) !== null) {
    lastEnd = tailStart + m.index + m[0].length;
  }
  if (lastEnd > 0) return lastEnd;
  const lastNl = text.lastIndexOf("\n");
  if (lastNl > tailStart) return lastNl + 1;
  return text.length;
}

export interface HtmlSliceResult {
  html: string;
  sliceStart: number;
  sliceEnd: number;
  bodyStart: number;
  size: number;
  mtimeMs: number;
}

/**
 * Produce a fast, self-contained HTML slice from a 100MB–2GB HTML file in <5ms,
 * preserving original `<head>` CSS + `<base>` relative URL resolution for images/videos/audio.
 */
export async function readHtmlSlice(
  abs: string,
  st: fs.Stats,
  opts: { mountToken: string; relPath: string; offset?: number; length?: number },
): Promise<HtmlSliceResult> {
  const env = await readHtmlEnvelope(abs, st);
  const length = Math.max(32_768, Math.min(opts.length ?? DEFAULT_HTML_SLICE_BYTES, MAX_HTML_SLICE_BYTES));
  const rawOffset = Math.max(env.bodyStartByte, Math.min(Math.floor(opts.offset ?? env.bodyStartByte), st.size));

  let sliceStart = rawOffset;
  let sliceEnd = rawOffset;
  let bodyHtml = "";

  if (rawOffset < st.size) {
    const fh = await fs.promises.open(abs, "r");
    try {
      const readLen = Math.min(length, st.size - rawOffset);
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await fh.read(buf, 0, readLen, rawOffset);
      const atStart = rawOffset <= env.bodyStartByte;
      const atEnd = rawOffset + bytesRead >= st.size;
      const trimmed = trimUtf8Boundaries(buf.subarray(0, bytesRead), atStart, atEnd);
      const decoded = trimmed.slice.toString("utf8");

      const startChar = atStart ? 0 : snapHtmlStart(decoded);
      const endChar = atEnd ? decoded.length : snapHtmlEnd(decoded);
      const safeEnd = endChar > startChar ? endChar : decoded.length;
      bodyHtml = decoded.slice(startChar, safeEnd);

      // Strip trailing </body></html> when at EOF so we wrap cleanly once
      if (atEnd) {
        bodyHtml = bodyHtml.replace(/<\/body>\s*<\/html>\s*$/i, "");
      }

      const startByteDelta = Buffer.byteLength(decoded.slice(0, startChar), "utf8");
      const endByteDelta = Buffer.byteLength(decoded.slice(0, safeEnd), "utf8");
      sliceStart = rawOffset + trimmed.leadingTrimmed + startByteDelta;
      sliceEnd = rawOffset + trimmed.leadingTrimmed + endByteDelta;
    } finally {
      await fh.close();
    }
  }

  // Compute <base href> pointing to the containing directory on our streaming preview mount.
  const dirPosix = path.posix.dirname(opts.relPath.replace(/\\/g, "/"));
  const encodedDir =
    dirPosix === "." || dirPosix === ""
      ? ""
      : `${dirPosix.split("/").map(encodeURIComponent).join("/")}/`;
  const baseHref = `/api/universal/fs/preview/${opts.mountToken}/${encodedDir}`;

  // Strip any existing <base> inside headInner so relative paths always resolve via our mount
  const cleanHead = env.headInner.replace(/<base\b[^>]*>/gi, "");

  const html = `<!DOCTYPE html>
<html>
<head>
  <base href="${baseHref}" />
  ${cleanHead}
</head>
${env.bodyOpenTag}
${bodyHtml}
</body>
</html>`;

  return {
    html,
    sliceStart,
    sliceEnd,
    bodyStart: env.bodyStartByte,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
  };
}

export interface LargeFileSearchMatch {
  offset: number;
  snippet: string;
}

export interface LargeFileSearchResult {
  matches: LargeFileSearchMatch[];
  scannedBytes: number;
  totalBytes: number;
  truncated: boolean;
  nextOffset: number | null;
}

/** Stream-search a file up to 2GB on disk without loading it into memory. */
export async function searchLargeFile(
  abs: string,
  st: fs.Stats,
  opts: { query: string; startOffset?: number; limit?: number; caseSensitive?: boolean; timeoutMs?: number },
): Promise<LargeFileSearchResult> {
  const query = opts.query;
  const totalBytes = st.size;
  const startOffset = Math.max(0, Math.min(Math.floor(opts.startOffset ?? 0), totalBytes));
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const caseSensitive = opts.caseSensitive === true;
  const timeoutMs = Math.max(500, Math.min(opts.timeoutMs ?? 5000, 15_000));

  if (!query || startOffset >= totalBytes) {
    return { matches: [], scannedBytes: 0, totalBytes, truncated: false, nextOffset: null };
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  const needleByteLen = Buffer.byteLength(query, "utf8");
  const overlapChars = Math.max(query.length + 64, 128);
  const matches: LargeFileSearchMatch[] = [];
  const deadline = Date.now() + timeoutMs;

  let cursorByte = startOffset;
  let carry = "";
  let carryStartByte = startOffset;
  let truncated = false;
  let nextOffset: number | null = null;

  const stream = fs.createReadStream(abs, {
    start: startOffset,
    highWaterMark: 256 * 1024,
  });

  try {
    for await (const rawChunk of stream) {
      const chunkBuf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const chunkStr = chunkBuf.toString("utf8");
      const combined = carry + chunkStr;
      const haystack = caseSensitive ? combined : combined.toLowerCase();

      let pos = 0;
      const minNewCharIdx = carry.length > needle.length ? carry.length - needle.length + 1 : 0;
      while (true) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        if (idx >= minNewCharIdx || carryStartByte === startOffset) {
          const byteOffset = carryStartByte + Buffer.byteLength(combined.slice(0, idx), "utf8");
          const snippetStart = Math.max(0, idx - 50);
          const snippetEnd = Math.min(combined.length, idx + query.length + 90);
          const snippet = combined
            .slice(snippetStart, snippetEnd)
            .replace(/\s+/g, " ")
            .trim();
          matches.push({ offset: byteOffset, snippet });
          if (matches.length >= limit) {
            truncated = true;
            nextOffset = Math.min(totalBytes, byteOffset + Math.max(1, needleByteLen));
            break;
          }
        }
        pos = idx + Math.max(1, needle.length);
      }

      cursorByte += chunkBuf.length;

      if (truncated) break;
      if (Date.now() >= deadline && cursorByte < totalBytes) {
        truncated = true;
        nextOffset = cursorByte;
        break;
      }

      if (combined.length > overlapChars) {
        const keep = combined.slice(combined.length - overlapChars);
        carryStartByte = cursorByte - Buffer.byteLength(keep, "utf8");
        carry = keep;
      } else {
        carry = combined;
      }
    }
  } finally {
    stream.destroy();
  }

  return {
    matches,
    scannedBytes: cursorByte - startOffset,
    totalBytes,
    truncated,
    nextOffset,
  };
}

/** Stream any file up to 2GB with full HTTP `206 Partial Content` Range support. */
export function createStreamingFileResponse(
  abs: string,
  st: fs.Stats,
  mime: string,
  opts: {
    rangeHeader?: string | null;
    headOnly?: boolean;
    extraHeaders?: Record<string, string>;
  } = {},
): Response {
  const size = st.size;
  const baseHeaders: Record<string, string> = {
    "Content-Type": mime,
    "Content-Disposition": "inline",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "X-File-Size": String(size),
    "X-File-Mtime": String(Math.round(st.mtimeMs)),
    ...(opts.extraHeaders ?? {}),
  };

  let status = 200;
  let start = 0;
  let end = size > 0 ? size - 1 : 0;

  const rangeHeader = opts.rangeHeader?.trim();
  if (rangeHeader && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
    if (!m) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
      });
    }
    const startStr = m[1] ?? "";
    const endStr = m[2] ?? "";
    if (!startStr && !endStr) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
      });
    }
    if (!startStr && endStr) {
      const suffix = Number(endStr);
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(startStr);
      end = endStr ? Math.min(size - 1, Number(endStr)) : size - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size || start > end) {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "Content-Range": `bytes */${size}` },
      });
    }
    status = 206;
    baseHeaders["Content-Range"] = `bytes ${start}-${end}/${size}`;
  }

  const contentLength = size === 0 ? 0 : end - start + 1;
  baseHeaders["Content-Length"] = String(contentLength);

  if (opts.headOnly || size === 0) {
    return new Response(null, { status, headers: baseHeaders });
  }

  let nodeStream: fs.ReadStream | null = null;
  const webStream = new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream = fs.createReadStream(abs, { start, end, highWaterMark: 64 * 1024 });
      nodeStream.on("data", (chunk: string | Buffer) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        try {
          controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        } catch {
          nodeStream?.destroy();
        }
      });
      nodeStream.on("end", () => {
        try {
          controller.close();
        } catch {}
      });
      nodeStream.on("error", (err) => {
        try {
          controller.error(err);
        } catch {}
      });
    },
    cancel() {
      nodeStream?.destroy();
      nodeStream = null;
    },
  });

  return new Response(webStream, { status, headers: baseHeaders });
}
