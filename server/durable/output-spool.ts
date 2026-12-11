/**
 * Bounded tool output buffering and disk overflow spooling.
 *
 * Uses `@earendil-works/chord/output`'s `OutputBuffer` to keep an exact,
 * bounded tail window in live Durable documents (preventing unbounded RAM /
 * SQLite bloat when a build or test command streams megabytes), while spilling
 * the complete raw output to disk so the UI can paginate through full logs on
 * demand.
 */
import { appendFile, mkdir, open, readdir, stat, unlink } from "node:fs/promises";
import * as path from "node:path";
import { OutputBuffer, utf8ByteLength } from "@earendil-works/chord/output";
import type { ToolOutputOverflow } from "../../shared/durable-types";

export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 16 * 1024;
export const DEFAULT_TOOL_OUTPUT_MAX_LINES = 300;
const SPOOL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SPOOL_MAX_FILES = 400;

function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 96);
  return cleaned || "unknown";
}

export class ToolOutputChannel {
  private readonly buffer: OutputBuffer;
  private readonly filePath: string;
  private totalBytes = 0;
  private spilled = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private dirReady = false;
  private pendingSpill = "";

  constructor(
    private readonly dir: string,
    turnId: string,
    toolCallId: string,
    opts?: { maxBytes?: number; maxLines?: number },
  ) {
    this.buffer = new OutputBuffer({
      maxBytes: opts?.maxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES,
      maxLines: opts?.maxLines ?? DEFAULT_TOOL_OUTPUT_MAX_LINES,
      retain: "tail",
    });
    this.filePath = path.join(dir, `${safeSegment(turnId)}-${safeSegment(toolCallId)}.log`);
  }

  /** Append a streaming chunk, spilling to disk once the bounded window drops data. */
  push(chunk: string): { text: string; overflow: ToolOutputOverflow | null } {
    if (!chunk) return this.snapshot();
    const prevSnapshot = this.spilled ? null : this.buffer.snapshot();
    this.totalBytes += utf8ByteLength(chunk);
    this.buffer.push(chunk);
    const snap = this.buffer.snapshot();
    if (snap.droppedBytes > 0 || snap.droppedLines > 0) {
      if (!this.spilled) {
        this.spilled = true;
        // Backfill the retained prefix before overflow so the spill file holds
        // the complete output from the beginning of the stream.
        const initialPrefix = prevSnapshot?.text ?? "";
        this.queueWrite(initialPrefix + chunk);
      } else {
        this.queueWrite(chunk);
      }
    }
    return this.formatSnapshot(snap);
  }

  /** Replace the full output (e.g. a final `tool_call_update` with a complete string). */
  setFull(text: string): { text: string; overflow: ToolOutputOverflow | null } {
    const fresh = new OutputBuffer({
      maxBytes: DEFAULT_TOOL_OUTPUT_MAX_BYTES,
      maxLines: DEFAULT_TOOL_OUTPUT_MAX_LINES,
      retain: "tail",
    });
    fresh.push(text);
    fresh.end();
    const snap = fresh.snapshot();
    const bytes = utf8ByteLength(text);
    this.totalBytes = bytes;
    if (snap.droppedBytes > 0 || snap.droppedLines > 0) {
      this.spilled = true;
      this.pendingSpill = "";
      this.writeQueue = this.writeQueue.then(async () => {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        this.dirReady = true;
        const { writeFile } = await import("node:fs/promises");
        await writeFile(this.filePath, text, { encoding: "utf8", mode: 0o600 });
      });
    }
    return this.formatSnapshot(snap);
  }

  snapshot(): { text: string; overflow: ToolOutputOverflow | null } {
    return this.formatSnapshot(this.buffer.snapshot());
  }

  async finish(): Promise<{ text: string; overflow: ToolOutputOverflow | null }> {
    this.buffer.end();
    await this.flushSpill();
    return this.snapshot();
  }

  private queueWrite(chunk: string): void {
    this.pendingSpill += chunk;
    if (this.pendingSpill.length < 4096) return;
    void this.flushSpill();
  }

  private async flushSpill(): Promise<void> {
    if (!this.pendingSpill) {
      await this.writeQueue;
      return;
    }
    const payload = this.pendingSpill;
    this.pendingSpill = "";
    this.writeQueue = this.writeQueue
      .then(async () => {
        if (!this.dirReady) {
          await mkdir(this.dir, { recursive: true, mode: 0o700 });
          this.dirReady = true;
        }
        await appendFile(this.filePath, payload, { encoding: "utf8", mode: 0o600 });
      })
      .catch((err) => {
        console.warn(`[ToolOutputSpool] failed writing ${this.filePath}:`, err);
      });
    await this.writeQueue;
  }

  private formatSnapshot(snap: ReturnType<OutputBuffer["snapshot"]>): {
    text: string;
    overflow: ToolOutputOverflow | null;
  } {
    if (snap.droppedBytes <= 0 && snap.droppedLines <= 0) {
      return { text: snap.text, overflow: null };
    }
    return {
      text: snap.text,
      overflow: {
        path: this.filePath,
        totalBytes: this.totalBytes,
        droppedBytes: snap.droppedBytes,
        droppedLines: snap.droppedLines,
      },
    };
  }
}

export class ToolOutputSpool {
  private readonly channels = new Map<string, ToolOutputChannel>();

  constructor(readonly rootDir: string) {}

  channelFor(
    turnId: string,
    toolCallId: string,
    opts?: { maxBytes?: number; maxLines?: number },
  ): ToolOutputChannel {
    const key = `${turnId}\0${toolCallId}`;
    let ch = this.channels.get(key);
    if (!ch) {
      ch = new ToolOutputChannel(this.rootDir, turnId, toolCallId, opts);
      this.channels.set(key, ch);
    }
    return ch;
  }

  async finishTurn(turnId: string): Promise<void> {
    const prefix = `${turnId}\0`;
    const active: ToolOutputChannel[] = [];
    for (const [key, ch] of this.channels) {
      if (key.startsWith(prefix)) {
        active.push(ch);
        this.channels.delete(key);
      }
    }
    await Promise.all(active.map((ch) => ch.finish()));
  }

  /** Read a UTF-8 byte range of a spilled log file (strictly confined inside `rootDir`). */
  async readSlice(
    filePath: string,
    offset = 0,
    limit = 32 * 1024,
  ): Promise<{ text: string; offset: number; nextOffset: number | null; totalBytes: number }> {
    const resolvedRoot = path.resolve(this.rootDir);
    const resolvedFile = path.resolve(filePath);
    if (!resolvedFile.startsWith(resolvedRoot + path.sep)) {
      throw new Error("Tool output path outside spool directory");
    }
    const info = await stat(resolvedFile);
    const totalBytes = info.size;
    const safeOffset = Math.max(0, Math.min(Math.floor(offset), totalBytes));
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 256 * 1024));
    const bytesToRead = Math.min(safeLimit, totalBytes - safeOffset);
    if (bytesToRead <= 0) {
      return { text: "", offset: safeOffset, nextOffset: null, totalBytes };
    }
    const handle = await open(resolvedFile, "r");
    try {
      const buf = Buffer.alloc(bytesToRead);
      const { bytesRead } = await handle.read(buf, 0, bytesToRead, safeOffset);
      const next = safeOffset + bytesRead;
      return {
        text: buf.subarray(0, bytesRead).toString("utf8"),
        offset: safeOffset,
        nextOffset: next < totalBytes ? next : null,
        totalBytes,
      };
    } finally {
      await handle.close();
    }
  }

  /** Prune old overflow logs to keep disk usage bounded. */
  async prune(now = Date.now()): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.rootDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    const files: Array<{ file: string; mtime: number }> = [];
    for (const name of entries) {
      if (!name.endsWith(".log")) continue;
      const file = path.join(this.rootDir, name);
      try {
        const info = await stat(file);
        if (now - info.mtimeMs > SPOOL_RETENTION_MS) {
          await unlink(file).catch(() => {});
        } else {
          files.push({ file, mtime: info.mtimeMs });
        }
      } catch {
        // concurrently removed
      }
    }
    files.sort((a, b) => a.mtime - b.mtime);
    for (const { file } of files.slice(0, Math.max(0, files.length - SPOOL_MAX_FILES))) {
      await unlink(file).catch(() => {});
    }
  }
}
