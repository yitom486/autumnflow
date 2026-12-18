/**
 * Per-conversation read / unread tracking persisted to localStorage.
 *
 * - First boot records `baselineMs` so existing historical conversations never
 *   flash as unread after an upgrade or fresh install.
 * - Any non-active conversation whose `lastMessageAt` advances past its last
 *   read watermark (or that finishes a background run while inactive) becomes
 *   unread until opened or explicitly marked read.
 * - Users can also toggle "标为未读 / 标为已读" from the session context menu.
 */
import { create } from "zustand";

const STORAGE_KEY = "acp_session_read_v1";
const MAX_TRACKED_ENTRIES = 500;

export interface SessionReadSnapshot {
  baselineMs: number;
  lastReadAt: Record<string, number>;
  manualUnread: Record<string, true>;
}

interface SessionReadState extends SessionReadSnapshot {
  ensureBaseline: (maxCatalogActivityMs: number) => void;
  markRead: (conversationId: number | string, activityMs?: number) => void;
  markUnread: (conversationId: number | string) => void;
  markBackgroundCompleted: (conversationId: number | string, activityMs?: number) => void;
  resetForTests: () => void;
}

function loadPersisted(): SessionReadSnapshot {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { baselineMs: 0, lastReadAt: {}, manualUnread: {} };
    const parsed = JSON.parse(raw) as Partial<SessionReadSnapshot> | null;
    if (!parsed || typeof parsed !== "object") {
      return { baselineMs: 0, lastReadAt: {}, manualUnread: {} };
    }
    const baselineMs =
      typeof parsed.baselineMs === "number" && Number.isFinite(parsed.baselineMs) && parsed.baselineMs > 0
        ? parsed.baselineMs
        : 0;
    const lastReadAt: Record<string, number> = {};
    if (parsed.lastReadAt && typeof parsed.lastReadAt === "object") {
      for (const [k, v] of Object.entries(parsed.lastReadAt)) {
        if (typeof v === "number" && Number.isFinite(v) && v > 0) {
          lastReadAt[k] = v;
        }
      }
    }
    const manualUnread: Record<string, true> = {};
    if (parsed.manualUnread && typeof parsed.manualUnread === "object") {
      for (const [k, v] of Object.entries(parsed.manualUnread)) {
        if (v === true) manualUnread[k] = true;
      }
    }
    return { baselineMs, lastReadAt, manualUnread };
  } catch {
    return { baselineMs: 0, lastReadAt: {}, manualUnread: {} };
  }
}

function pruneMap(map: Record<string, number>): Record<string, number> {
  const keys = Object.keys(map);
  if (keys.length <= MAX_TRACKED_ENTRIES) return map;
  const sorted = keys.sort((a, b) => (map[b] ?? 0) - (map[a] ?? 0)).slice(0, MAX_TRACKED_ENTRIES);
  const next: Record<string, number> = {};
  for (const key of sorted) {
    next[key] = map[key]!;
  }
  return next;
}

function savePersisted(snapshot: SessionReadSnapshot): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore quota / SSR storage errors.
  }
}

export function isSessionUnread(
  state: SessionReadSnapshot,
  row: {
    conversationId: number;
    hasMessages?: boolean;
    running?: boolean;
    lastMessageAt?: number | null;
  },
  activeConversationId: number | null,
): boolean {
  const key = String(row.conversationId);
  if (state.manualUnread[key]) {
    return true;
  }
  if (activeConversationId != null && row.conversationId === activeConversationId) {
    return false;
  }
  if (row.running || !row.hasMessages) {
    return false;
  }
  const activityMs = row.lastMessageAt ?? 0;
  if (activityMs <= 0) return false;
  const watermark = Math.max(state.baselineMs, state.lastReadAt[key] ?? 0);
  if (watermark <= 0) return false;
  return activityMs > watermark;
}

export const useSessionReadStore = create<SessionReadState>((set, get) => ({
  ...loadPersisted(),
  ensureBaseline: (maxCatalogActivityMs) => {
    const curr = get();
    if (curr.baselineMs > 0) return;
    const baselineMs = Math.max(Date.now(), maxCatalogActivityMs > 0 ? maxCatalogActivityMs : 0);
    const next: SessionReadSnapshot = {
      baselineMs,
      lastReadAt: curr.lastReadAt,
      manualUnread: curr.manualUnread,
    };
    set(next);
    savePersisted(next);
  },
  markRead: (conversationId, activityMs) => {
    const key = String(conversationId);
    const curr = get();
    const prevTs = curr.lastReadAt[key] ?? 0;
    const nextTs = Math.max(Date.now(), activityMs ?? 0, prevTs);
    const hadManual = Boolean(curr.manualUnread[key]);
    if (!hadManual && prevTs >= nextTs) return;

    const lastReadAt = pruneMap({ ...curr.lastReadAt, [key]: nextTs });
    let manualUnread = curr.manualUnread;
    if (hadManual) {
      manualUnread = { ...curr.manualUnread };
      delete manualUnread[key];
    }
    const next: SessionReadSnapshot = {
      baselineMs: curr.baselineMs || nextTs,
      lastReadAt,
      manualUnread,
    };
    set(next);
    savePersisted(next);
  },
  markUnread: (conversationId) => {
    const key = String(conversationId);
    const curr = get();
    if (curr.manualUnread[key]) return;
    const manualUnread: Record<string, true> = { ...curr.manualUnread, [key]: true };
    const next: SessionReadSnapshot = {
      baselineMs: curr.baselineMs || Date.now(),
      lastReadAt: curr.lastReadAt,
      manualUnread,
    };
    set(next);
    savePersisted(next);
  },
  markBackgroundCompleted: (conversationId, activityMs) => {
    const key = String(conversationId);
    const curr = get();
    const watermark = Math.max(curr.baselineMs, curr.lastReadAt[key] ?? 0);
    // If lastMessageAt already crossed watermark, timestamp comparison alone marks it unread.
    if (activityMs && activityMs > watermark) return;
    if (curr.manualUnread[key]) return;
    const manualUnread: Record<string, true> = { ...curr.manualUnread, [key]: true };
    const next: SessionReadSnapshot = {
      baselineMs: curr.baselineMs || Date.now(),
      lastReadAt: curr.lastReadAt,
      manualUnread,
    };
    set(next);
    savePersisted(next);
  },
  resetForTests: () => {
    const empty: SessionReadSnapshot = { baselineMs: 0, lastReadAt: {}, manualUnread: {} };
    set(empty);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  },
}));
