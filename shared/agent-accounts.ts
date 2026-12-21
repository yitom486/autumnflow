/**
 * Shared types and pure output/answer parsers for multi-account management and
 * host-managed sign-in flows (Antigravity OAuth callback, Codex OAuth / device
 * code, and OpenCode managed XDG data homes).
 */

export type AccountProviderId = "antigravity" | "codex" | "opencode";

export type SignInMode = "oauth-callback" | "browser" | "device-code" | "terminal";

export type SignInPhase =
  | "starting"
  | "waiting"
  | "verifying"
  | "signedIn"
  | "failed"
  | "cancelled"
  | "expired";

export const SIGN_IN_SETTLED_PHASES: ReadonlySet<SignInPhase> = new Set([
  "signedIn",
  "failed",
  "cancelled",
  "expired",
]);

export const SYSTEM_DEFAULT_ACCOUNT_ID = "system-default";

export interface ManagedAccountView {
  id: string;
  provider: AccountProviderId;
  label: string;
  email: string | null;
  subtitle: string | null;
  isSystemDefault: boolean;
  active: boolean;
  signedIn: boolean;
  createdAt: number;
  homeDir?: string;
}

export interface HostSignInFlowView {
  flowId: string;
  agentId: string;
  provider: AccountProviderId;
  accountId: string | null;
  mode: SignInMode;
  phase: SignInPhase;
  url?: string | null;
  userCode?: string | null;
  needsCodeInput: boolean;
  error?: string | null;
  hint?: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface AgentAccountsSnapshot {
  agentId: string;
  provider: AccountProviderId;
  supportedModes: SignInMode[];
  activeAccountId: string;
  accounts: ManagedAccountView[];
  flow: HostSignInFlowView | null;
  canSaveCurrentSnapshot: boolean;
}

export function resolveAccountProvider(
  agentId?: string | null,
  runtimeId?: string | null,
  command?: string | null,
): AccountProviderId | null {
  const id = (agentId ?? "").trim().toLowerCase();
  const rt = (runtimeId ?? "").trim().toLowerCase();
  const cmd = (command ?? "").trim().toLowerCase();
  if (id === "antigravity" || id === "antigravity-stdio" || rt === "antigravity-cli" || /\bagy\b/.test(cmd)) {
    return "antigravity";
  }
  if (id === "codex" || rt === "codex-native" || /\bcodex(?:-acp)?\b/.test(cmd)) {
    return "codex";
  }
  if (id === "opencode" || rt === "opencode" || /\bopencode\b/.test(cmd)) {
    return "opencode";
  }
  return null;
}

export function supportedSignInModesFor(provider: AccountProviderId): SignInMode[] {
  switch (provider) {
    case "antigravity":
      return ["oauth-callback"];
    case "codex":
      return ["browser", "device-code"];
    case "opencode":
      return ["terminal"];
  }
}

// Strip ANSI CSI/OSC escape sequences so CLI link/code parsing works across PTY & pipe outputs.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsiEscapes(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

const MAX_AUTH_CHARS = 16_384;
const AGY_LOGIN_REDIRECT = "https://antigravity.google/oauth-callback";
const AGY_AUTH_PATHS = new Set(["/o/oauth2/auth", "/o/oauth2/v2/auth"]);

/**
 * Extracts Google's official Antigravity OAuth sign-in URL from one line of `agy acp --login` output.
 * Rejects arbitrary/unrelated URLs so only verified Google OAuth links are offered to the user.
 */
export function parseAgyLoginLink(line: string): string | null {
  const cleaned = stripAnsiEscapes(line).trim();
  if (!cleaned || cleaned.length > MAX_AUTH_CHARS) return null;
  const candidates = cleaned.match(/https:\/\/\S+/g);
  if (!candidates) return null;
  for (const rawCandidate of candidates) {
    const candidate = rawCandidate.replace(/[.,;:)\]]+$/, "");
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    const singleParam = (name: string): string =>
      url.searchParams.getAll(name).length === 1 ? (url.searchParams.get(name) ?? "") : "";
    const valid =
      url.origin === "https://accounts.google.com" &&
      AGY_AUTH_PATHS.has(url.pathname) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      singleParam("response_type") === "code" &&
      singleParam("redirect_uri") === AGY_LOGIN_REDIRECT &&
      /^\S{1,512}$/.test(singleParam("state"));
    if (valid) return candidate;
  }
  return null;
}

/**
 * Validates the user-pasted answer for `agy acp --login`: either a bare single-line code
 * or the full `https://antigravity.google/oauth-callback?code=...` redirect URL.
 */
export function parseAgyLoginAnswer(pasted: string): string | null {
  const answer = pasted.trim();
  if (!answer || answer.length > MAX_AUTH_CHARS) return null;
  for (const ch of answer) {
    if (ch < " " || ch === "\x7f") return null;
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(answer);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    return /\s/.test(answer) ? null : answer;
  }
  return `${parsed.origin}${parsed.pathname}` === AGY_LOGIN_REDIRECT && Boolean(parsed.searchParams.get("code"))
    ? answer
    : null;
}

const CODEX_AUTH_HOST = "auth.openai.com";
const CODEX_AUTH_URL_MARKER = "navigate to this url to authenticate:";
const CODEX_DEVICE_CODE_MARKER = "one-time code";

export function isCodexAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:" && parsed.hostname === CODEX_AUTH_HOST;
  } catch {
    return false;
  }
}

/** Extracts the OpenAI OAuth URL printed by `codex login`. */
export function parseCodexLoginAuthUrl(output: string): string | null {
  const plain = stripAnsiEscapes(output);
  const markerIndex = plain.toLowerCase().indexOf(CODEX_AUTH_URL_MARKER);
  const searchable = markerIndex >= 0 ? plain.slice(markerIndex + CODEX_AUTH_URL_MARKER.length) : plain;
  const matches = searchable.matchAll(/(https:\/\/\S+?)[.,;:)\]]*(?:\s|$)/g);
  for (const m of matches) {
    const candidate = m[1];
    if (!candidate || !isCodexAuthUrl(candidate)) continue;
    // If preceded by the explicit marker, wait for whitespace/newline to avoid emitting a truncated mid-chunk URL.
    if (markerIndex >= 0 && !/\s$/.test(m[0])) continue;
    try {
      return new URL(candidate).toString();
    } catch {
      continue;
    }
  }
  return null;
}

/** Extracts `{ url, userCode }` from `codex login --device-auth` output. */
export function parseCodexDeviceAuthPrompt(
  output: string,
): { url: string; userCode: string } | null {
  const plain = stripAnsiEscapes(output);
  const markerIndex = plain.toLowerCase().indexOf(CODEX_DEVICE_CODE_MARKER);
  if (markerIndex === -1) return null;
  const url = [...plain.slice(0, markerIndex).matchAll(/https:\/\/\S+/g)]
    .map((m) => m[0].replace(/[.,;:)\]]+$/, ""))
    .find(isCodexAuthUrl);
  const afterMarkerLine = plain.slice(markerIndex).replace(/^[^\n]*\n/, "");
  if (afterMarkerLine === plain.slice(markerIndex)) return null;
  const codeMatch = /^\s*([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)\s/.exec(afterMarkerLine);
  if (!url || !codeMatch?.[1]) return null;
  try {
    return { url: new URL(url).toString(), userCode: codeMatch[1] };
  } catch {
    return null;
  }
}
