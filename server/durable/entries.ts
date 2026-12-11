/**
 * Immutable Durable transcript entry definitions for AutumnFlow.
 *
 * Every committed conversation turn, user input, compaction boundary, rewind
 * marker, provider notice, and system note is stored as an immutable Entry
 * inside `@earendil-works/pi-durable`'s Session. Forks inherit ancestry up to
 * an exact `EntryId` with zero data duplication.
 */
import { defineEntry, type EntryRecord } from "@earendil-works/pi-durable";
import type {
  CompactionEntryData,
  NoticeEntryData,
  RewindEntryData,
  SystemEntryData,
  TranscriptEntryView,
  TurnEntryData,
  UserEntryData,
} from "../../shared/durable-types";

export const AfUserEntry = defineEntry<UserEntryData>("af.user");
export const AfTurnEntry = defineEntry<TurnEntryData>("af.turn");
export const AfCompactionEntry = defineEntry<CompactionEntryData>("af.compaction");
export const AfRewindEntry = defineEntry<RewindEntryData>("af.rewind");
export const AfNoticeEntry = defineEntry<NoticeEntryData>("af.notice");
export const AfSystemEntry = defineEntry<SystemEntryData>("af.system");

/** Narrow a raw Durable `EntryRecord` into a typed `TranscriptEntryView`, or null if unknown. */
export function toTranscriptEntryView(record: EntryRecord): TranscriptEntryView | null {
  const id = Number(record.id);
  const conversationId = Number(record.conversationId);
  if (AfUserEntry.is(record)) {
    return { id, conversationId, kind: "af.user", data: record.data };
  }
  if (AfTurnEntry.is(record)) {
    return { id, conversationId, kind: "af.turn", data: record.data };
  }
  if (AfCompactionEntry.is(record)) {
    return { id, conversationId, kind: "af.compaction", data: record.data };
  }
  if (AfRewindEntry.is(record)) {
    return { id, conversationId, kind: "af.rewind", data: record.data };
  }
  if (AfNoticeEntry.is(record)) {
    return { id, conversationId, kind: "af.notice", data: record.data };
  }
  if (AfSystemEntry.is(record)) {
    return { id, conversationId, kind: "af.system", data: record.data };
  }
  return null;
}
