import type { AgentPrefs } from "./types";

/* localStorage-backed client UI preferences: per-agent prefs and last active agent. */

const AGENT_PREFS_KEY = "acp_agent_prefs_v1";

export function loadAgentPrefs(): Record<string, AgentPrefs> {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(AGENT_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, AgentPrefs>;
    }
    return {};
  } catch {
    return {};
  }
}

export function persistAgentPrefs(prefs: Record<string, AgentPrefs>) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(AGENT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors (private mode / quota)
  }
}

const ACTIVE_AGENT_KEY = "acp_active_agent_id_v1";

export function loadInitialActiveAgentId(): string {
  try {
    if (typeof window !== "undefined" && window.location?.search) {
      const p = new URLSearchParams(window.location.search).get("agent");
      if (p && p.trim()) return p.trim();
    }
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(ACTIVE_AGENT_KEY);
      if (saved && typeof saved === "string" && saved.trim()) {
        return saved.trim();
      }
    }
    return "codex";
  } catch {
    return "codex";
  }
}

export function persistActiveAgentId(id: string): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(ACTIVE_AGENT_KEY, id);
  } catch {
    // ignore storage errors
  }
}
