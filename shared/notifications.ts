/**
 * Shared desktop & web notification contract for AutumnFlow.
 *
 * Covers blocking user interactions (tool permissions, high-risk ops alerts,
 * multi-choice questions, elicitations, execution plan approvals, built-in
 * browser human takeover), multi-session turn settlements, background tasks,
 * and runtime authentication prompts.
 */

export type NotificationCategory =
  | "interaction"
  | "browser_human"
  | "task_done"
  | "background_task"
  | "auth_required"
  | "system";

export type NotificationUrgency = "low" | "normal" | "critical";

export type NotificationClickAction =
  | {
      readonly kind: "open_conversation";
      readonly conversationId: number;
    }
  | {
      readonly kind: "open_browser";
      readonly conversationId: number | null;
      readonly tabId?: string | null;
      readonly cwd?: string | null;
    }
  | {
      readonly kind: "open_auth";
      readonly agentId?: string | null;
    }
  | {
      readonly kind: "focus";
    };

export interface DesktopNotificationRequest {
  readonly category: NotificationCategory;
  /** Cross-window deduplication key (`test:*` bypasses dedupe). */
  readonly dedupeKey: string;
  readonly title: string;
  readonly body: string;
  readonly urgency?: NotificationUrgency;
  readonly silent?: boolean;
  /**
   * When true, show the OS notification even if an AutumnFlow window is currently
   * focused (used for background-session alerts when the user opted in, and for
   * explicit test notifications).
   */
  readonly allowWhenFocused?: boolean;
  /** Request taskbar flash (Windows/Linux) or Dock bounce (macOS) when unfocused. */
  readonly flashFrame?: boolean;
  readonly conversationId?: number | null;
  readonly action?: NotificationClickAction;
}

export interface NotificationPreferences {
  /** Master switch for all AutumnFlow system notifications. */
  enabled: boolean;
  /** Permission cards, high-risk ops, questions, elicitations, and plan approvals. */
  interactions: boolean;
  /** Built-in browser `browser_request_human` (login / 2FA / CAPTCHA). */
  browserHuman: boolean;
  /** Active and background conversation turn completion / error / interruption. */
  taskCompletion: boolean;
  /** Long-running background terminal & subagent task completions / failures. */
  backgroundTasks: boolean;
  /** Agent runtime auth expiry (`awaiting_auth`). */
  authRequired: boolean;
  /** Notify about *other* conversations even while an AutumnFlow window is focused. */
  notifyOtherSessionsWhenFocused: boolean;
  /** Suppress OS notification sound. */
  silent: boolean;
  /** Sync OS badge count and flash taskbar / bounce Dock for pending items. */
  flashTaskbar: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: Readonly<NotificationPreferences> = {
  enabled: true,
  interactions: true,
  browserHuman: true,
  taskCompletion: true,
  backgroundTasks: true,
  authRequired: true,
  notifyOtherSessionsWhenFocused: true,
  silent: false,
  flashTaskbar: true,
};

const VALID_CATEGORIES: ReadonlySet<string> = new Set<NotificationCategory>([
  "interaction",
  "browser_human",
  "task_done",
  "background_task",
  "auth_required",
  "system",
]);

const VALID_URGENCIES: ReadonlySet<string> = new Set<NotificationUrgency>([
  "low",
  "normal",
  "critical",
]);

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function asNonEmptyTrimmed(value: unknown, maxLen: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function parseClickAction(
  raw: unknown,
  fallbackConversationId: number | null,
): NotificationClickAction {
  if (raw && typeof raw === "object" && !Array.isArray(raw) && "kind" in raw) {
    const kind = raw.kind;
    if (kind === "open_conversation" && "conversationId" in raw && isPositiveInt(raw.conversationId)) {
      return { kind: "open_conversation", conversationId: raw.conversationId };
    }
    if (kind === "open_browser") {
      const conversationId =
        "conversationId" in raw && isPositiveInt(raw.conversationId) ? raw.conversationId : fallbackConversationId;
      const tabId = "tabId" in raw && typeof raw.tabId === "string" ? raw.tabId.slice(0, 120) : null;
      const cwd = "cwd" in raw && typeof raw.cwd === "string" ? raw.cwd.slice(0, 500) : null;
      return { kind: "open_browser", conversationId, tabId, cwd };
    }
    if (kind === "open_auth") {
      const agentId = "agentId" in raw && typeof raw.agentId === "string" ? raw.agentId.slice(0, 120) : null;
      return { kind: "open_auth", agentId };
    }
    if (kind === "focus") {
      return { kind: "focus" };
    }
  }
  if (fallbackConversationId !== null) {
    return { kind: "open_conversation", conversationId: fallbackConversationId };
  }
  return { kind: "focus" };
}

/**
 * Validate and sanitize an untrusted IPC payload into a strict
 * `DesktopNotificationRequest`. Returns `null` when required fields are missing.
 */
export function parseDesktopNotificationRequest(raw: unknown): DesktopNotificationRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const title = "title" in raw ? asNonEmptyTrimmed(raw.title, 160) : "";
  const body = "body" in raw ? asNonEmptyTrimmed(raw.body, 500) : "";
  if (!title || !body) return null;

  const rawCategory = "category" in raw && typeof raw.category === "string" ? raw.category : "task_done";
  const category: NotificationCategory = VALID_CATEGORIES.has(rawCategory)
    ? (rawCategory as NotificationCategory)
    : "task_done";

  const rawUrgency = "urgency" in raw && typeof raw.urgency === "string" ? raw.urgency : "normal";
  const urgency: NotificationUrgency = VALID_URGENCIES.has(rawUrgency)
    ? (rawUrgency as NotificationUrgency)
    : "normal";

  const conversationId =
    "conversationId" in raw && isPositiveInt(raw.conversationId) ? raw.conversationId : null;

  const rawDedupeKey = "dedupeKey" in raw ? asNonEmptyTrimmed(raw.dedupeKey, 240) : "";
  const rawTurnId = "turnId" in raw ? asNonEmptyTrimmed(raw.turnId, 200) : "";
  const dedupeKey =
    rawDedupeKey || `${category}:${conversationId ?? "global"}:${rawTurnId || title}`;

  const silent = "silent" in raw && raw.silent === true;
  const allowWhenFocused = "allowWhenFocused" in raw && raw.allowWhenFocused === true;
  const defaultFlash = category === "interaction" || category === "browser_human" || urgency === "critical";
  const flashFrame =
    "flashFrame" in raw && typeof raw.flashFrame === "boolean" ? raw.flashFrame : defaultFlash;
  const action = parseClickAction("action" in raw ? raw.action : undefined, conversationId);

  return {
    category,
    dedupeKey,
    title,
    body,
    urgency,
    silent,
    allowWhenFocused,
    flashFrame,
    conversationId,
    action,
  };
}

export function sanitizeNotificationPreferences(raw: unknown): NotificationPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
  const pickBool = (key: keyof NotificationPreferences): boolean => {
    const val = (raw as Record<string, unknown>)[key];
    return typeof val === "boolean" ? val : DEFAULT_NOTIFICATION_PREFERENCES[key];
  };
  return {
    enabled: pickBool("enabled"),
    interactions: pickBool("interactions"),
    browserHuman: pickBool("browserHuman"),
    taskCompletion: pickBool("taskCompletion"),
    backgroundTasks: pickBool("backgroundTasks"),
    authRequired: pickBool("authRequired"),
    notifyOtherSessionsWhenFocused: pickBool("notifyOtherSessionsWhenFocused"),
    silent: pickBool("silent"),
    flashTaskbar: pickBool("flashTaskbar"),
  };
}

export function isCategoryEnabled(
  prefs: NotificationPreferences,
  category: NotificationCategory,
): boolean {
  if (category === "system") return true;
  if (!prefs.enabled) return false;
  switch (category) {
    case "interaction":
      return prefs.interactions;
    case "browser_human":
      return prefs.browserHuman;
    case "task_done":
      return prefs.taskCompletion;
    case "background_task":
      return prefs.backgroundTasks;
    case "auth_required":
      return prefs.authRequired;
    default: {
      const _exhaustive: never = category;
      return Boolean(_exhaustive);
    }
  }
}

export interface NotificationDeliveryDecision {
  readonly shouldSend: boolean;
  readonly allowWhenFocused: boolean;
}

/**
 * Pure policy deciding whether a renderer-originated notification should be
 * dispatched given user preferences, window focus state, and whether the user
 * is currently viewing the originating conversation.
 */
export function evaluateNotificationDelivery(input: {
  prefs: NotificationPreferences;
  category: NotificationCategory;
  windowFocused: boolean;
  isActiveConversation: boolean;
  forceTest?: boolean;
}): NotificationDeliveryDecision {
  if (input.forceTest) {
    return { shouldSend: true, allowWhenFocused: true };
  }
  if (!isCategoryEnabled(input.prefs, input.category)) {
    return { shouldSend: false, allowWhenFocused: false };
  }
  if (!input.windowFocused) {
    return { shouldSend: true, allowWhenFocused: false };
  }
  // User is actively focused on this exact conversation: never spam an OS toast.
  if (input.isActiveConversation) {
    return { shouldSend: false, allowWhenFocused: false };
  }
  // App is focused, but on a different conversation: honor user's background-session setting.
  if (input.prefs.notifyOtherSessionsWhenFocused) {
    return { shouldSend: true, allowWhenFocused: true };
  }
  return { shouldSend: false, allowWhenFocused: false };
}
