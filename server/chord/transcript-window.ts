import { nodeCompression } from "@earendil-works/chord/compression";
import type { TranscriptWindowDto } from "../../shared/contracts";
import type {
  DurablePromptBlock,
  DurableToolCall,
  JsonValue,
  TranscriptEntryView,
} from "../../shared/durable-types";

export const INITIAL_TRANSCRIPT_WINDOW_BYTES = 4 * 1024 * 1024;
export const LOAD_EARLIER_PAGE_BYTES = 4 * 1024 * 1024;
export const MAX_UNCOMPRESSED_WINDOW_BYTES = 40 * 1024 * 1024;
export const MAX_WIRE_PART_BYTES = 12 * 1024 * 1024;
export const MAX_SINGLE_ENTRY_WIRE_BYTES = 10 * 1024 * 1024;
export const COMPRESS_CHECK_THRESHOLD_BYTES = 10 * 1024 * 1024;

export interface PreparedTranscriptEntry {
  entry: TranscriptEntryView;
  bytes: number;
}

export interface TranscriptWindowState {
  entries: TranscriptEntryView[];
  entryBytes: Map<number, number>;
  totalBytes: number;
  hasEarlier: boolean;
}

function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function imageBlockSrc(block: Extract<DurablePromptBlock, { type: "image" }>): string {
  return block.data.startsWith("data:") ? block.data : `data:${block.mimeType};base64,${block.data}`;
}

function areUserImagesCoveredByBlocks(
  blocks: readonly DurablePromptBlock[],
  images: ReadonlyArray<{ src: string; mimeType: string }>,
): boolean {
  if (images.length === 0) return false;
  const blockImageSrcs = new Set<string>();
  for (const block of blocks) {
    if (block.type === "image") {
      blockImageSrcs.add(imageBlockSrc(block));
    }
  }
  if (blockImageSrcs.size === 0) return false;
  return images.every((img) => blockImageSrcs.has(img.src));
}

function trimJsonPayload(value: JsonValue, maxChars = 4096): JsonValue {
  if (value === null) return null;
  if (typeof value === "string") {
    return value.length <= maxChars
      ? value
      : `${value.slice(0, maxChars)}\n... [已省略过长输出，共 ${value.length} 字符]`;
  }
  const serialized = JSON.stringify(value);
  if (serialized.length <= maxChars) return value;
  return `${serialized.slice(0, maxChars)}\n... [已省略过长结构，原长 ${serialized.length} 字符]`;
}

function compactSingleTurnEntry(
  entry: Extract<TranscriptEntryView, { kind: "af.turn" }>,
  targetBytes: number,
): { entry: TranscriptEntryView; bytes: number } {
  let bytes = jsonUtf8Bytes(entry);
  if (bytes <= targetBytes || entry.data.toolCalls.length === 0) {
    return { entry, bytes };
  }

  const toolCalls: DurableToolCall[] = entry.data.toolCalls.map((tc) => ({ ...tc }));
  const ranked = toolCalls
    .map((tc, index) => ({
      index,
      size:
        jsonUtf8Bytes(tc.rawOutput) +
        jsonUtf8Bytes(tc.rawInput) +
        jsonUtf8Bytes(tc.content) +
        jsonUtf8Bytes(tc.rawError),
    }))
    .sort((a, b) => b.size - a.size);

  for (const item of ranked) {
    const tc = toolCalls[item.index];
    toolCalls[item.index] = {
      ...tc,
      rawOutput: trimJsonPayload(tc.rawOutput, 2048),
      rawInput: trimJsonPayload(tc.rawInput, 2048),
      rawError: trimJsonPayload(tc.rawError, 1024),
      content: tc.content.length > 0 ? [] : tc.content,
    };
    const next: TranscriptEntryView = {
      ...entry,
      data: { ...entry.data, toolCalls },
    };
    bytes = jsonUtf8Bytes(next);
    if (bytes <= targetBytes) {
      return { entry: next, bytes };
    }
  }

  const finalEntry: TranscriptEntryView = {
    ...entry,
    data: { ...entry.data, toolCalls },
  };
  return { entry: finalEntry, bytes: jsonUtf8Bytes(finalEntry) };
}

/**
 * Prepare a transcript entry for Chord wire transmission:
 * - Strip redundant `af.user.images` when already carried by `af.user.blocks`.
 * - Compact oversized single `af.turn` tool payloads if above `MAX_SINGLE_ENTRY_WIRE_BYTES`.
 */
export function prepareEntryForWire(entry: TranscriptEntryView): PreparedTranscriptEntry {
  let candidate: TranscriptEntryView = entry;
  if (
    candidate.kind === "af.user" &&
    candidate.data.images.length > 0 &&
    areUserImagesCoveredByBlocks(candidate.data.blocks, candidate.data.images)
  ) {
    candidate = {
      ...candidate,
      data: { ...candidate.data, images: [] },
    };
  }

  let bytes = jsonUtf8Bytes(candidate);
  if (bytes > MAX_SINGLE_ENTRY_WIRE_BYTES && candidate.kind === "af.turn") {
    const compacted = compactSingleTurnEntry(candidate, MAX_SINGLE_ENTRY_WIRE_BYTES);
    candidate = compacted.entry;
    bytes = compacted.bytes;
  }

  return { entry: candidate, bytes };
}

export function measureWindowWireBytes(
  entries: readonly TranscriptEntryView[],
  uncompressedBytes: number,
  thresholdBytes = COMPRESS_CHECK_THRESHOLD_BYTES,
): number {
  if (uncompressedBytes <= thresholdBytes) return uncompressedBytes;
  const payload: TranscriptWindowDto = {
    entries: [...entries],
    hasEarlier: true,
    oldestEntryId: entries[0]?.id ?? null,
  };
  const jsonBytes = Buffer.from(JSON.stringify(payload), "utf8");
  return nodeCompression.deflate(jsonBytes).byteLength;
}

export function buildInitialTranscriptWindow(
  entries: readonly TranscriptEntryView[],
  dbHasEarlier: boolean,
  opts?: {
    initialBytes?: number;
    maxUncompressedBytes?: number;
    maxWireBytes?: number;
  },
): { window: TranscriptWindowDto; entryBytes: Map<number, number>; totalBytes: number } {
  const initialBytes = opts?.initialBytes ?? INITIAL_TRANSCRIPT_WINDOW_BYTES;
  const maxUncompressedBytes = opts?.maxUncompressedBytes ?? MAX_UNCOMPRESSED_WINDOW_BYTES;
  const maxWireBytes = opts?.maxWireBytes ?? MAX_WIRE_PART_BYTES;

  const selectedDesc: TranscriptEntryView[] = [];
  const entryBytes = new Map<number, number>();
  let totalBytes = 0;

  for (let i = entries.length - 1; i >= 0; i--) {
    const prepared = prepareEntryForWire(entries[i]);
    if (
      selectedDesc.length > 0 &&
      (totalBytes + prepared.bytes > initialBytes || totalBytes + prepared.bytes > maxUncompressedBytes)
    ) {
      break;
    }
    selectedDesc.push(prepared.entry);
    entryBytes.set(prepared.entry.id, prepared.bytes);
    totalBytes += prepared.bytes;
  }

  const selected = selectedDesc.reverse();
  while (
    selected.length > 1 &&
    totalBytes > COMPRESS_CHECK_THRESHOLD_BYTES &&
    measureWindowWireBytes(selected, totalBytes) > maxWireBytes
  ) {
    const dropped = selected.shift()!;
    totalBytes -= entryBytes.get(dropped.id) ?? 0;
    entryBytes.delete(dropped.id);
  }

  const hasEarlier = dbHasEarlier || selected.length < entries.length;
  return {
    window: {
      entries: selected,
      hasEarlier,
      oldestEntryId: selected.length > 0 ? selected[0].id : null,
    },
    entryBytes,
    totalBytes,
  };
}

export function appendLiveEntries(
  state: TranscriptWindowState,
  fresh: readonly TranscriptEntryView[],
  opts: {
    windowLimit: number;
    pendingReads: boolean;
    maxUncompressedBytes?: number;
    maxWireBytes?: number;
  },
): {
  entries: TranscriptEntryView[];
  entryBytes: Map<number, number>;
  totalBytes: number;
  hasEarlier: boolean;
  changed: boolean;
} {
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? MAX_UNCOMPRESSED_WINDOW_BYTES;
  const maxWireBytes = opts.maxWireBytes ?? MAX_WIRE_PART_BYTES;

  const existingIds = new Set(state.entries.map((e) => e.id));
  const incoming = fresh.filter((e) => !existingIds.has(e.id)).sort((a, b) => a.id - b.id);
  if (incoming.length === 0) {
    return {
      entries: state.entries,
      entryBytes: state.entryBytes,
      totalBytes: state.totalBytes,
      hasEarlier: state.hasEarlier,
      changed: false,
    };
  }

  const nextEntries = [...state.entries];
  const nextEntryBytes = new Map(state.entryBytes);
  let totalBytes = state.totalBytes;

  for (const item of incoming) {
    const prepared = prepareEntryForWire(item);
    nextEntries.push(prepared.entry);
    nextEntryBytes.set(prepared.entry.id, prepared.bytes);
    totalBytes += prepared.bytes;
  }

  let dropped = false;
  while (
    nextEntries.length > 1 &&
    ((!opts.pendingReads && nextEntries.length > opts.windowLimit) || totalBytes > maxUncompressedBytes)
  ) {
    const oldest = nextEntries.shift()!;
    totalBytes -= nextEntryBytes.get(oldest.id) ?? 0;
    nextEntryBytes.delete(oldest.id);
    dropped = true;
  }

  while (
    nextEntries.length > 1 &&
    totalBytes > COMPRESS_CHECK_THRESHOLD_BYTES &&
    measureWindowWireBytes(nextEntries, totalBytes) > maxWireBytes
  ) {
    const oldest = nextEntries.shift()!;
    totalBytes -= nextEntryBytes.get(oldest.id) ?? 0;
    nextEntryBytes.delete(oldest.id);
    dropped = true;
  }

  return {
    entries: nextEntries,
    entryBytes: nextEntryBytes,
    totalBytes,
    hasEarlier: state.hasEarlier || dropped,
    changed: true,
  };
}

export function prependEarlierEntries(
  state: {
    entries: TranscriptEntryView[];
    entryBytes: Map<number, number>;
    totalBytes: number;
  },
  pageEntries: readonly TranscriptEntryView[],
  pageHasEarlier: boolean,
  opts?: {
    pageBytes?: number;
    maxUncompressedBytes?: number;
    maxWireBytes?: number;
  },
): {
  entries: TranscriptEntryView[];
  entryBytes: Map<number, number>;
  totalBytes: number;
  loaded: number;
  hasEarlier: boolean;
} {
  const pageBytes = opts?.pageBytes ?? LOAD_EARLIER_PAGE_BYTES;
  const maxUncompressedBytes = opts?.maxUncompressedBytes ?? MAX_UNCOMPRESSED_WINDOW_BYTES;
  const maxWireBytes = opts?.maxWireBytes ?? MAX_WIRE_PART_BYTES;

  const takenDesc: TranscriptEntryView[] = [];
  const addedMap = new Map<number, number>();
  let addedBytes = 0;

  for (let i = pageEntries.length - 1; i >= 0; i--) {
    const prepared = prepareEntryForWire(pageEntries[i]);
    if (state.totalBytes + addedBytes + prepared.bytes > maxUncompressedBytes) {
      break;
    }
    if (takenDesc.length > 0 && addedBytes + prepared.bytes > pageBytes) {
      break;
    }
    takenDesc.push(prepared.entry);
    addedMap.set(prepared.entry.id, prepared.bytes);
    addedBytes += prepared.bytes;
  }

  const taken = takenDesc.reverse();
  let merged = [...taken, ...state.entries];
  let totalBytes = state.totalBytes + addedBytes;

  while (
    taken.length > 0 &&
    totalBytes > COMPRESS_CHECK_THRESHOLD_BYTES &&
    measureWindowWireBytes(merged, totalBytes) > maxWireBytes
  ) {
    const dropped = taken.shift()!;
    const b = addedMap.get(dropped.id) ?? 0;
    addedMap.delete(dropped.id);
    totalBytes -= b;
    merged = [...taken, ...state.entries];
  }

  const nextEntryBytes = new Map(state.entryBytes);
  for (const [id, b] of addedMap) {
    nextEntryBytes.set(id, b);
  }

  const loaded = taken.length;
  const hasEarlier = loaded === 0 ? false : pageHasEarlier || loaded < pageEntries.length;
  return {
    entries: merged,
    entryBytes: nextEntryBytes,
    totalBytes,
    loaded,
    hasEarlier,
  };
}
