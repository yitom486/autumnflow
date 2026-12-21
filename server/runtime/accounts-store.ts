/**
 * Managed multi-account storage for Antigravity, Codex (ChatGPT), and OpenCode.
 *
 * Isolation strategy (aligned with Orca's proven host-managed account model):
 * - Codex: isolated `CODEX_HOME` directories under `<appHome>/accounts/codex/<id>/home`
 *   (mirrors non-secret `config.toml` from `~/.codex`, keeps `auth.json` isolated per account).
 * - OpenCode: isolated `XDG_DATA_HOME` directories under `<appHome>/accounts/opencode/<id>/data`
 *   (isolates `opencode/auth.json` and `opencode/opencode.db` per account).
 * - Antigravity: snapshots the native token file (`~/.gemini/antigravity-cli/antigravity-oauth-token`)
 *   under `<appHome>/accounts/antigravity/<id>/token.json` (0o600) so switching restores the
 *   selected Google account cleanly into `agy`'s active slot and restarts the runtime.
 *
 * Secret hygiene: tokens and raw auth files NEVER leave the server; only display labels
 * (unverified JWT email / plan / provider key names) are returned to clients.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  SYSTEM_DEFAULT_ACCOUNT_ID,
  type AccountProviderId,
  type ManagedAccountView,
} from "../../shared/agent-accounts";
import { ensureAppHome } from "../universal/app-paths";
import { resolveNativeCodexHome } from "./catalog";

const MAX_MANAGED_ACCOUNTS = 32;
const MAX_CREDENTIAL_BYTES = 64 * 1024;

interface StoredAccountRecord {
  id: string;
  label: string;
  email: string | null;
  subtitle: string | null;
  subjectHash: string | null;
  createdAt: number;
}

interface ProviderAccountsFile {
  activeAccountId: string;
  accounts: StoredAccountRecord[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
}

function writePrivateFileAtomic(filePath: string, contents: string): void {
  ensurePrivateDir(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, contents, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore
    }
  }
  renameSync(tmpPath, filePath);
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[\w-]+$/.test(parts[1] ?? "")) return null;
  try {
    const json = Buffer.from(parts[1]!, "base64url").toString("utf8");
    return asRecord(JSON.parse(json));
  } catch {
    return null;
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readSmallFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_CREDENTIAL_BYTES) return null;
    return raw;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Provider-specific credential inspection (display metadata only, zero secrets)
// ---------------------------------------------------------------------------

export interface CodexAuthSummary {
  signedIn: boolean;
  email: string | null;
  subtitle: string | null;
  subjectHash: string | null;
  fingerprint: string | null;
}

export function inspectCodexAuthHome(codexHome: string): CodexAuthSummary {
  const authPath = join(codexHome, "auth.json");
  const raw = readSmallFile(authPath);
  if (!raw || !raw.trim()) {
    return { signedIn: false, email: null, subtitle: null, subjectHash: null, fingerprint: null };
  }
  const fingerprint = sha256Hex(raw);
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(raw));
  } catch {
    return { signedIn: false, email: null, subtitle: null, subjectHash: null, fingerprint };
  }
  if (!parsed) {
    return { signedIn: false, email: null, subtitle: null, subjectHash: null, fingerprint };
  }

  const tokens = asRecord(parsed.tokens);
  const apiKey = typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY.trim().length > 0;
  const accessToken = typeof tokens?.access_token === "string" && tokens.access_token.trim().length > 0;
  const refreshToken = typeof tokens?.refresh_token === "string" && tokens.refresh_token.trim().length > 0;
  const idTokenClaims = decodeJwtPayload(tokens?.id_token) ?? decodeJwtPayload(tokens?.access_token);
  const authClaims = asRecord(idTokenClaims?.["https://api.openai.com/auth"]);
  const email =
    (typeof idTokenClaims?.email === "string" && idTokenClaims.email.trim()) ||
    (typeof parsed.email === "string" && parsed.email.trim()) ||
    null;
  const plan =
    (typeof authClaims?.chatgpt_plan_type === "string" && authClaims.chatgpt_plan_type.trim()) ||
    null;
  const accountId =
    (typeof tokens?.account_id === "string" && tokens.account_id.trim()) ||
    (typeof authClaims?.chatgpt_account_id === "string" && authClaims.chatgpt_account_id.trim()) ||
    null;
  const sub =
    (typeof idTokenClaims?.sub === "string" && idTokenClaims.sub.trim()) ||
    accountId ||
    email ||
    null;

  const signedIn = Boolean(accessToken || refreshToken || apiKey);
  const subtitle = plan
    ? `ChatGPT ${plan}`
    : apiKey
      ? "OpenAI API Key"
      : signedIn
        ? "ChatGPT OAuth"
        : null;

  return {
    signedIn,
    email,
    subtitle,
    subjectHash: sub ? sha256Hex(`codex:${sub}:${accountId ?? ""}`) : null,
    fingerprint,
  };
}

export interface AntigravityTokenSummary {
  readable: boolean;
  signedIn: boolean;
  email: string | null;
  subtitle: string | null;
  subjectHash: string | null;
  rawContents: string | null;
}

function decodeKeyringWrapped(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("go-keyring-base64:")) {
    return Buffer.from(trimmed.slice("go-keyring-base64:".length), "base64").toString("utf8");
  }
  if (trimmed.startsWith("go-keyring-encoded:")) {
    return Buffer.from(trimmed.slice("go-keyring-encoded:".length), "hex").toString("utf8");
  }
  return trimmed;
}

export function inspectAntigravityTokenFile(tokenPath: string): AntigravityTokenSummary {
  const raw = readSmallFile(tokenPath);
  if (!raw || !raw.trim()) {
    return { readable: false, signedIn: false, email: null, subtitle: null, subjectHash: null, rawContents: null };
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(decodeKeyringWrapped(raw)));
  } catch {
    return { readable: false, signedIn: false, email: null, subtitle: null, subjectHash: null, rawContents: null };
  }
  if (!parsed) {
    return { readable: false, signedIn: false, email: null, subtitle: null, subjectHash: null, rawContents: null };
  }
  const nestedToken = asRecord(parsed.token) ?? parsed;
  const accessToken =
    (typeof nestedToken.access_token === "string" && nestedToken.access_token.trim()) ||
    (typeof nestedToken.accessToken === "string" && nestedToken.accessToken.trim()) ||
    "";
  const refreshToken =
    (typeof nestedToken.refresh_token === "string" && nestedToken.refresh_token.trim()) ||
    (typeof nestedToken.refreshToken === "string" && nestedToken.refreshToken.trim()) ||
    "";
  const idToken = nestedToken.id_token ?? nestedToken.idToken ?? parsed.id_token ?? parsed.idToken;
  const claims = decodeJwtPayload(idToken);
  const email = typeof claims?.email === "string" && claims.email.trim() ? claims.email.trim() : null;
  const sub = typeof claims?.sub === "string" && claims.sub.trim() ? claims.sub.trim() : null;
  const signedIn = Boolean(accessToken || refreshToken);
  const identityKey = sub
    ? `agy:sub:${sub}`
    : refreshToken
      ? `agy:rt:${refreshToken}`
      : accessToken
        ? `agy:at:${accessToken}`
        : null;

  return {
    readable: true,
    signedIn,
    email,
    subtitle: signedIn ? "Google Antigravity OAuth" : null,
    subjectHash: identityKey ? sha256Hex(identityKey) : null,
    rawContents: raw,
  };
}

export interface OpenCodeAuthSummary {
  signedIn: boolean;
  subtitle: string | null;
  providers: string[];
}

export function resolveSystemCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = resolveNativeCodexHome(env);
  if (explicit) return explicit;
  const home =
    process.platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || homedir();
  return join(home, ".codex");
}

export function resolveSystemOpenCodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) return join(xdg, "opencode");
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) return join(localAppData, "opencode");
  }
  const home = env.HOME?.trim() || homedir();
  return join(home, ".local", "share", "opencode");
}

export function inspectOpenCodeDataDir(dataDir: string): OpenCodeAuthSummary {
  const authPath = join(dataDir, "auth.json");
  const raw = readSmallFile(authPath);
  if (!raw || !raw.trim()) {
    return { signedIn: false, subtitle: null, providers: [] };
  }
  try {
    const parsed = asRecord(JSON.parse(raw));
    if (!parsed) return { signedIn: false, subtitle: null, providers: [] };
    const providers = Object.keys(parsed).filter((k) => {
      const v = parsed[k];
      return v !== null && v !== undefined && (typeof v !== "string" || v.trim().length > 0);
    });
    return {
      signedIn: providers.length > 0,
      subtitle: providers.length > 0 ? `已配置: ${providers.slice(0, 4).join(", ")}` : null,
      providers,
    };
  } catch {
    return { signedIn: false, subtitle: null, providers: [] };
  }
}

export function resolveSystemAntigravityTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  const home =
    process.platform === "win32"
      ? env.USERPROFILE?.trim() || env.HOME?.trim() || homedir()
      : env.HOME?.trim() || homedir();
  return join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

// ---------------------------------------------------------------------------
// ManagedAccountsStore
// ---------------------------------------------------------------------------

export interface ManagedAccountsStoreOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
}

export class ManagedAccountsStore {
  private readonly rootDir: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: ManagedAccountsStoreOptions = {}) {
    this.env = options.env ?? process.env;
    this.rootDir = options.rootDir ?? join(ensureAppHome(this.env), "accounts");
  }

  private providerDir(provider: AccountProviderId): string {
    return join(this.rootDir, provider);
  }

  private stateFilePath(provider: AccountProviderId): string {
    return join(this.providerDir(provider), "accounts.json");
  }

  private readProviderState(provider: AccountProviderId): ProviderAccountsFile {
    const file = this.stateFilePath(provider);
    if (!existsSync(file)) {
      return { activeAccountId: SYSTEM_DEFAULT_ACCOUNT_ID, accounts: [] };
    }
    try {
      const parsed = asRecord(JSON.parse(readFileSync(file, "utf8")));
      const rawAccounts = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      const accounts: StoredAccountRecord[] = [];
      for (const item of rawAccounts) {
        const rec = asRecord(item);
        if (!rec || typeof rec.id !== "string" || !rec.id.trim()) continue;
        accounts.push({
          id: rec.id.trim(),
          label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : rec.id.trim(),
          email: typeof rec.email === "string" && rec.email.trim() ? rec.email.trim() : null,
          subtitle: typeof rec.subtitle === "string" && rec.subtitle.trim() ? rec.subtitle.trim() : null,
          subjectHash: typeof rec.subjectHash === "string" && rec.subjectHash.trim() ? rec.subjectHash.trim() : null,
          createdAt: typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) ? rec.createdAt : Date.now(),
        });
      }
      const activeRaw = typeof parsed?.activeAccountId === "string" ? parsed.activeAccountId : SYSTEM_DEFAULT_ACCOUNT_ID;
      const activeValid =
        activeRaw === SYSTEM_DEFAULT_ACCOUNT_ID || accounts.some((a) => a.id === activeRaw);
      return {
        activeAccountId: activeValid ? activeRaw : SYSTEM_DEFAULT_ACCOUNT_ID,
        accounts,
      };
    } catch {
      return { activeAccountId: SYSTEM_DEFAULT_ACCOUNT_ID, accounts: [] };
    }
  }

  private writeProviderState(provider: AccountProviderId, state: ProviderAccountsFile): void {
    writePrivateFileAtomic(this.stateFilePath(provider), JSON.stringify(state, null, 2));
  }

  private assertSafeAccountId(accountId: string): string {
    const clean = accountId.trim();
    if (!clean || !/^[a-zA-Z0-9_-]{1,80}$/.test(clean)) {
      throw new Error("无效的账号 ID");
    }
    return clean;
  }

  codexManagedHome(accountId: string): string {
    const safeId = this.assertSafeAccountId(accountId);
    return join(this.providerDir("codex"), safeId, "home");
  }

  opencodeManagedDataRoot(accountId: string): string {
    const safeId = this.assertSafeAccountId(accountId);
    return join(this.providerDir("opencode"), safeId, "data");
  }

  antigravitySnapshotPath(accountId: string): string {
    const safeId = this.assertSafeAccountId(accountId);
    return join(this.providerDir("antigravity"), safeId, "token.json");
  }

  getActiveAccountId(provider: AccountProviderId): string {
    return this.readProviderState(provider).activeAccountId;
  }

  /**
   * Returns extra environment variables required by the active managed account
   * when spawning a runtime subprocess.
   */
  resolveRuntimeEnv(provider: AccountProviderId): Record<string, string> {
    const state = this.readProviderState(provider);
    if (state.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
      return {};
    }
    if (provider === "codex") {
      const home = this.codexManagedHome(state.activeAccountId);
      ensurePrivateDir(home);
      this.syncCodexConfigToml(home);
      return { CODEX_HOME: home };
    }
    if (provider === "opencode") {
      const dataRoot = this.opencodeManagedDataRoot(state.activeAccountId);
      ensurePrivateDir(join(dataRoot, "opencode"));
      return process.platform === "win32"
        ? { XDG_DATA_HOME: dataRoot, LOCALAPPDATA: dataRoot }
        : { XDG_DATA_HOME: dataRoot };
    }
    return {};
  }

  /**
   * Resolves environment overrides for signing into a specific target account
   * (either system-default or a managed profile).
   */
  resolveSignInEnv(provider: AccountProviderId, accountId: string): Record<string, string> {
    if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
      if (provider === "codex") {
        const home = resolveNativeCodexHome(this.env);
        return home ? { CODEX_HOME: home } : {};
      }
      return {};
    }
    if (provider === "codex") {
      const home = this.codexManagedHome(accountId);
      ensurePrivateDir(home);
      this.syncCodexConfigToml(home);
      return { CODEX_HOME: home };
    }
    if (provider === "opencode") {
      const dataRoot = this.opencodeManagedDataRoot(accountId);
      ensurePrivateDir(join(dataRoot, "opencode"));
      return process.platform === "win32"
        ? { XDG_DATA_HOME: dataRoot, LOCALAPPDATA: dataRoot }
        : { XDG_DATA_HOME: dataRoot };
    }
    return {};
  }

  /** Mirrors user's non-secret `~/.codex/config.toml` into managed Codex homes when missing. */
  private syncCodexConfigToml(targetHome: string): void {
    const systemHome = resolveSystemCodexHome(this.env);
    if (!systemHome || systemHome === targetHome) return;
    const srcConfig = join(systemHome, "config.toml");
    const dstConfig = join(targetHome, "config.toml");
    if (existsSync(srcConfig) && !existsSync(dstConfig)) {
      try {
        copyFileSync(srcConfig, dstConfig);
      } catch {
        // non-fatal
      }
    }
  }

  /** Creates a new isolated managed account profile for Codex or OpenCode. */
  createManagedProfile(provider: "codex" | "opencode", label?: string): StoredAccountRecord {
    const state = this.readProviderState(provider);
    if (state.accounts.length >= MAX_MANAGED_ACCOUNTS) {
      throw new Error(`最多保存 ${MAX_MANAGED_ACCOUNTS} 个托管账号`);
    }
    const id = randomUUID();
    const index = state.accounts.length + 1;
    const record: StoredAccountRecord = {
      id,
      label: label?.trim() || `${provider === "codex" ? "ChatGPT" : "OpenCode"} 账号 #${index}`,
      email: null,
      subtitle: null,
      subjectHash: null,
      createdAt: Date.now(),
    };
    if (provider === "codex") {
      const home = this.codexManagedHome(id);
      ensurePrivateDir(home);
      this.syncCodexConfigToml(home);
    } else {
      ensurePrivateDir(join(this.opencodeManagedDataRoot(id), "opencode"));
    }
    state.accounts.push(record);
    this.writeProviderState(provider, state);
    return record;
  }

  /** Refreshes stored display metadata for a Codex profile after login completes. */
  refreshCodexAccountMetadata(accountId: string, activate = true): void {
    const state = this.readProviderState("codex");
    if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
      if (activate) {
        state.activeAccountId = SYSTEM_DEFAULT_ACCOUNT_ID;
        this.writeProviderState("codex", state);
      }
      return;
    }
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) return;
    const info = inspectCodexAuthHome(this.codexManagedHome(accountId));
    if (info.email) {
      target.email = info.email;
      target.label = info.email;
    }
    if (info.subtitle) target.subtitle = info.subtitle;
    if (info.subjectHash) target.subjectHash = info.subjectHash;
    if (activate) state.activeAccountId = accountId;
    this.writeProviderState("codex", state);
  }

  /** Refreshes OpenCode profile metadata and optionally activates it. */
  refreshOpenCodeAccountMetadata(accountId: string, activate = true): void {
    const state = this.readProviderState("opencode");
    if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
      if (activate) {
        state.activeAccountId = SYSTEM_DEFAULT_ACCOUNT_ID;
        this.writeProviderState("opencode", state);
      }
      return;
    }
    const target = state.accounts.find((a) => a.id === accountId);
    if (!target) return;
    const info = inspectOpenCodeDataDir(join(this.opencodeManagedDataRoot(accountId), "opencode"));
    if (info.subtitle) target.subtitle = info.subtitle;
    if (activate) state.activeAccountId = accountId;
    this.writeProviderState("opencode", state);
  }

  /**
   * Snapshots the currently active native Antigravity token file into the managed vault.
   * Deduplicates by Google subject / refresh-token hash so re-logging into the same Google
   * account updates its saved snapshot in place instead of creating duplicates.
   */
  saveCurrentAntigravitySnapshot(label?: string): StoredAccountRecord | null {
    const nativePath = resolveSystemAntigravityTokenPath(this.env);
    const info = inspectAntigravityTokenFile(nativePath);
    if (!info.readable || !info.signedIn || !info.rawContents) {
      return null;
    }
    const state = this.readProviderState("antigravity");
    const existing = info.subjectHash
      ? state.accounts.find((a) => a.subjectHash === info.subjectHash)
      : undefined;

    if (existing) {
      if (label?.trim()) existing.label = label.trim();
      else if (info.email) existing.label = info.email;
      existing.email = info.email ?? existing.email;
      existing.subtitle = info.subtitle ?? existing.subtitle;
      writePrivateFileAtomic(this.antigravitySnapshotPath(existing.id), info.rawContents);
      state.activeAccountId = existing.id;
      this.writeProviderState("antigravity", state);
      return existing;
    }

    if (state.accounts.length >= MAX_MANAGED_ACCOUNTS) {
      throw new Error(`最多保存 ${MAX_MANAGED_ACCOUNTS} 个 Antigravity 账号`);
    }
    const id = randomUUID();
    const record: StoredAccountRecord = {
      id,
      label: label?.trim() || info.email || `Google 账号 #${state.accounts.length + 1}`,
      email: info.email,
      subtitle: info.subtitle,
      subjectHash: info.subjectHash,
      createdAt: Date.now(),
    };
    writePrivateFileAtomic(this.antigravitySnapshotPath(id), info.rawContents);
    state.accounts.push(record);
    state.activeAccountId = id;
    this.writeProviderState("antigravity", state);
    return record;
  }

  canSaveCurrentSnapshot(provider: AccountProviderId): boolean {
    if (provider !== "antigravity") return false;
    const info = inspectAntigravityTokenFile(resolveSystemAntigravityTokenPath(this.env));
    return info.readable && info.signedIn;
  }

  /**
   * Selects an active account for `provider`.
   * For Antigravity managed snapshots, atomically restores the snapshot into the native
   * token slot (first snapshotting any unsaved native login so switching never loses it).
   */
  selectAccount(provider: AccountProviderId, accountId: string): string {
    const state = this.readProviderState(provider);
    if (
      accountId !== SYSTEM_DEFAULT_ACCOUNT_ID &&
      !state.accounts.some((a) => a.id === accountId)
    ) {
      throw new Error("未找到指定账号");
    }

    if (provider === "antigravity" && accountId !== SYSTEM_DEFAULT_ACCOUNT_ID) {
      const snapPath = this.antigravitySnapshotPath(accountId);
      const raw = readSmallFile(snapPath);
      if (!raw) {
        throw new Error("该 Antigravity 账号的本地凭据快照已缺失，请重新登录。");
      }
      // Preserve any unsaved native token before overwriting the slot.
      const nativePath = resolveSystemAntigravityTokenPath(this.env);
      const currentNative = inspectAntigravityTokenFile(nativePath);
      if (
        currentNative.readable &&
        currentNative.signedIn &&
        currentNative.subjectHash &&
        !state.accounts.some((a) => a.subjectHash === currentNative.subjectHash)
      ) {
        this.saveCurrentAntigravitySnapshot();
      }
      writePrivateFileAtomic(nativePath, raw);
    }

    const latest = this.readProviderState(provider);
    latest.activeAccountId = accountId;
    this.writeProviderState(provider, latest);
    return accountId;
  }

  deleteAccount(provider: AccountProviderId, accountId: string): void {
    if (accountId === SYSTEM_DEFAULT_ACCOUNT_ID) {
      throw new Error("不能删除系统默认账号");
    }
    const safeId = this.assertSafeAccountId(accountId);
    const state = this.readProviderState(provider);
    const nextAccounts = state.accounts.filter((a) => a.id !== safeId);
    if (nextAccounts.length === state.accounts.length) {
      throw new Error("未找到指定账号");
    }
    state.accounts = nextAccounts;
    if (state.activeAccountId === safeId) {
      state.activeAccountId = SYSTEM_DEFAULT_ACCOUNT_ID;
    }
    this.writeProviderState(provider, state);
    const accountDir = join(this.providerDir(provider), safeId);
    try {
      rmSync(accountDir, { recursive: true, force: true });
    } catch {
      // non-fatal cleanup error
    }
  }

  listAccounts(provider: AccountProviderId): {
    activeAccountId: string;
    accounts: ManagedAccountView[];
  } {
    const state = this.readProviderState(provider);
    const views: ManagedAccountView[] = [];

    if (provider === "codex") {
      const sysHome = resolveSystemCodexHome(this.env);
      const sysInfo = inspectCodexAuthHome(sysHome);
      views.push({
        id: SYSTEM_DEFAULT_ACCOUNT_ID,
        provider,
        label: sysInfo.email || "系统默认 (~/.codex)",
        email: sysInfo.email,
        subtitle: sysInfo.subtitle || (sysInfo.signedIn ? "本机登录" : "未登录"),
        isSystemDefault: true,
        active: state.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID,
        signedIn: sysInfo.signedIn,
        createdAt: 0,
        homeDir: sysHome,
      });
      for (const acc of state.accounts) {
        const home = this.codexManagedHome(acc.id);
        const info = inspectCodexAuthHome(home);
        views.push({
          id: acc.id,
          provider,
          label: info.email || acc.label,
          email: info.email ?? acc.email,
          subtitle: info.subtitle ?? acc.subtitle ?? (info.signedIn ? "ChatGPT OAuth" : "待登录"),
          isSystemDefault: false,
          active: state.activeAccountId === acc.id,
          signedIn: info.signedIn,
          createdAt: acc.createdAt,
          homeDir: home,
        });
      }
      return { activeAccountId: state.activeAccountId, accounts: views };
    }

    if (provider === "opencode") {
      const sysDir = resolveSystemOpenCodeDataDir(this.env);
      const sysInfo = inspectOpenCodeDataDir(sysDir);
      views.push({
        id: SYSTEM_DEFAULT_ACCOUNT_ID,
        provider,
        label: "系统默认 (opencode)",
        email: null,
        subtitle: sysInfo.subtitle || (sysInfo.signedIn ? "已登录" : "未检测到 auth.json"),
        isSystemDefault: true,
        active: state.activeAccountId === SYSTEM_DEFAULT_ACCOUNT_ID,
        signedIn: sysInfo.signedIn,
        createdAt: 0,
        homeDir: sysDir,
      });
      for (const acc of state.accounts) {
        const dir = join(this.opencodeManagedDataRoot(acc.id), "opencode");
        const info = inspectOpenCodeDataDir(dir);
        views.push({
          id: acc.id,
          provider,
          label: acc.label,
          email: null,
          subtitle: info.subtitle ?? acc.subtitle ?? "待登录（请在内置终端执行登录）",
          isSystemDefault: false,
          active: state.activeAccountId === acc.id,
          signedIn: info.signedIn,
          createdAt: acc.createdAt,
          homeDir: dir,
        });
      }
      return { activeAccountId: state.activeAccountId, accounts: views };
    }

    // Antigravity
    const nativePath = resolveSystemAntigravityTokenPath(this.env);
    const nativeInfo = inspectAntigravityTokenFile(nativePath);
    const nativeMatchedId =
      nativeInfo.subjectHash
        ? state.accounts.find((a) => a.subjectHash === nativeInfo.subjectHash)?.id ?? null
        : null;
    const effectiveActive = nativeMatchedId ?? state.activeAccountId;

    views.push({
      id: SYSTEM_DEFAULT_ACCOUNT_ID,
      provider,
      label: nativeInfo.email ? `${nativeInfo.email}（当前本机）` : "本机 Antigravity 槽位",
      email: nativeInfo.email,
      subtitle: nativeInfo.signedIn
        ? "当前生效凭据"
        : "使用 agy 登录（若使用系统钥匙串则不落本地文件）",
      isSystemDefault: true,
      active: effectiveActive === SYSTEM_DEFAULT_ACCOUNT_ID,
      signedIn: nativeInfo.signedIn,
      createdAt: 0,
    });
    for (const acc of state.accounts) {
      const snapInfo = inspectAntigravityTokenFile(this.antigravitySnapshotPath(acc.id));
      views.push({
        id: acc.id,
        provider,
        label: snapInfo.email || acc.label,
        email: snapInfo.email ?? acc.email,
        subtitle: snapInfo.subtitle ?? acc.subtitle ?? "已保存凭据快照",
        isSystemDefault: false,
        active: effectiveActive === acc.id,
        signedIn: snapInfo.signedIn,
        createdAt: acc.createdAt,
      });
    }
    return { activeAccountId: effectiveActive, accounts: views };
  }
}

let sharedAccountsStore: ManagedAccountsStore | null = null;

export function getManagedAccountsStore(): ManagedAccountsStore {
  if (!sharedAccountsStore) {
    sharedAccountsStore = new ManagedAccountsStore();
  }
  return sharedAccountsStore;
}
