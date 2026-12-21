import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SYSTEM_DEFAULT_ACCOUNT_ID,
  isCodexAuthUrl,
  parseAgyLoginAnswer,
  parseAgyLoginLink,
  parseCodexDeviceAuthPrompt,
  parseCodexLoginAuthUrl,
  resolveAccountProvider,
  stripAnsiEscapes,
} from "../../shared/agent-accounts";
import {
  ManagedAccountsStore,
  inspectAntigravityTokenFile,
  inspectCodexAuthHome,
  inspectOpenCodeDataDir,
} from "../../server/runtime/accounts-store";
import { HostSignInManager } from "../../server/runtime/host-sign-in";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

interface FakeProc {
  child: ChildProcess;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  stdinChunks: string[];
  killCalled: boolean;
  emitClose: (code: number | null) => void;
  emitError: (err: Error) => void;
}

function createFakeProcess(): FakeProc {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdinChunks: string[] = [];
  stdin.on("data", (chunk: Buffer | string) => {
    stdinChunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  });

  const procState = {
    exitCode: null as number | null,
    killed: false,
  };

  const fake = Object.assign(emitter, {
    stdout,
    stderr,
    stdin,
    get exitCode() {
      return procState.exitCode;
    },
    get killed() {
      return procState.killed;
    },
    kill: () => {
      procState.killed = true;
      return true;
    },
  });

  return {
    child: fake as unknown as ChildProcess,
    stdout,
    stderr,
    stdin,
    stdinChunks,
    get killCalled() {
      return procState.killed;
    },
    emitClose: (code) => {
      procState.exitCode = code;
      emitter.emit("close", code);
    },
    emitError: (err) => {
      emitter.emit("error", err);
    },
  };
}

async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("shared/agent-accounts parsers", () => {
  it("resolves provider IDs from agentId, runtimeId, or command", () => {
    expect(resolveAccountProvider("antigravity", null, null)).toBe("antigravity");
    expect(resolveAccountProvider("antigravity-stdio", null, null)).toBe("antigravity");
    expect(resolveAccountProvider("custom", "antigravity-cli", null)).toBe("antigravity");
    expect(resolveAccountProvider("custom", null, "/usr/local/bin/agy")).toBe("antigravity");
    expect(resolveAccountProvider("codex", null, null)).toBe("codex");
    expect(resolveAccountProvider("custom", null, "codex-acp")).toBe("codex");
    expect(resolveAccountProvider("opencode", null, null)).toBe("opencode");
    expect(resolveAccountProvider("claude", "claude-code", "claude")).toBeNull();
  });

  it("extracts valid Antigravity Google OAuth URLs and rejects spoofing/unrelated links", () => {
    const validUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc123&scope=openid";
    expect(parseAgyLoginLink(`\x1B[36mOpen this link:\x1B[0m ${validUrl}.`)).toBe(validUrl);

    // Wrong host
    expect(
      parseAgyLoginLink(
        "https://evil.example.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc",
      ),
    ).toBeNull();

    // Wrong redirect_uri
    expect(
      parseAgyLoginLink(
        "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fevil.example.com%2Fcb&state=abc",
      ),
    ).toBeNull();

    // Duplicate state parameter
    expect(
      parseAgyLoginLink(
        "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=a&state=b",
      ),
    ).toBeNull();
  });

  it("validates Antigravity callback URL and bare code answers", () => {
    const cb = "https://antigravity.google/oauth-callback?code=4/0A-secret-code&state=xyz";
    expect(parseAgyLoginAnswer(`  ${cb}  `)).toBe(cb);
    expect(parseAgyLoginAnswer("4/0A-single-token")).toBe("4/0A-single-token");

    // Reject missing code, unrelated URL, control characters, or whitespace
    expect(parseAgyLoginAnswer("https://antigravity.google/oauth-callback?state=xyz")).toBeNull();
    expect(parseAgyLoginAnswer("https://evil.example.com/oauth-callback?code=123")).toBeNull();
    expect(parseAgyLoginAnswer("line1\nline2")).toBeNull();
    expect(parseAgyLoginAnswer("code with spaces")).toBeNull();
    expect(parseAgyLoginAnswer("")).toBeNull();
  });

  it("parses Codex browser OAuth URL and device-code prompt with ANSI escapes", () => {
    expect(isCodexAuthUrl("https://auth.openai.com/oauth/authorize?client_id=abc")).toBe(true);
    expect(isCodexAuthUrl("https://example.com/oauth")).toBe(false);

    const browserOut =
      "\x1B[1mStarting local login server...\x1B[0m\nNavigate to this URL to authenticate:\nhttps://auth.openai.com/oauth/authorize?client_id=app_123&state=s1\nWaiting...";
    expect(parseCodexLoginAuthUrl(browserOut)).toBe(
      "https://auth.openai.com/oauth/authorize?client_id=app_123&state=s1",
    );

    const deviceOut = [
      "Welcome to Codex!",
      "1. Open \x1B[4mhttps://auth.openai.com/codex/device\x1B[0m in your browser.",
      "2. Enter this one-time code (expires in 15 minutes):",
      "   \x1B[32mABCD-EF12\x1B[0m",
      "",
    ].join("\n");
    expect(parseCodexDeviceAuthPrompt(deviceOut)).toEqual({
      url: "https://auth.openai.com/codex/device",
      userCode: "ABCD-EF12",
    });
    expect(stripAnsiEscapes("\x1B[31mhi\x1B[0m")).toBe("hi");
  });
});

describe("ManagedAccountsStore", () => {
  let tmpBase: string;
  let fakeHome: string;
  let storeRoot: string;
  let env: NodeJS.ProcessEnv;
  let store: ManagedAccountsStore;

  beforeEach(() => {
    tmpBase = mkdtempSync(join(tmpdir(), "autumnflow-accounts-test-"));
    fakeHome = join(tmpBase, "home");
    storeRoot = join(tmpBase, "app-accounts");
    mkdirSync(fakeHome, { recursive: true });
    env = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      CODEX_HOME: undefined,
      XDG_DATA_HOME: undefined,
    };
    store = new ManagedAccountsStore({ rootDir: storeRoot, env });
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("isolates Codex profiles with dedicated CODEX_HOME, copies config.toml, decodes JWT, and switches cleanly", () => {
    const nativeCodex = join(fakeHome, ".codex");
    mkdirSync(nativeCodex, { recursive: true });
    writeFileSync(join(nativeCodex, "config.toml"), 'model = "gpt-5.4"\n', "utf8");
    writeFileSync(
      join(nativeCodex, "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: "sys-at",
          id_token: makeJwt({
            sub: "sys-sub",
            email: "sys@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
          }),
        },
      }),
      "utf8",
    );

    const created = store.createManagedProfile("codex", "Work ChatGPT");
    const managedHome = store.codexManagedHome(created.id);
    // config.toml mirrored from native ~/.codex
    expect(readFileSync(join(managedHome, "config.toml"), "utf8")).toContain("gpt-5.4");
    // auth.json NOT copied — stays cleanly isolated
    expect(inspectCodexAuthHome(managedHome).signedIn).toBe(false);

    // Simulate login writing auth.json into managed home
    writeFileSync(
      join(managedHome, "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: "work-at",
          id_token: makeJwt({
            sub: "work-sub",
            email: "work@company.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "pro" },
          }),
        },
      }),
      "utf8",
    );
    store.refreshCodexAccountMetadata(created.id, true);

    expect(store.getActiveAccountId("codex")).toBe(created.id);
    expect(store.resolveRuntimeEnv("codex")).toEqual({ CODEX_HOME: managedHome });

    const listed = store.listAccounts("codex");
    expect(listed.activeAccountId).toBe(created.id);
    expect(listed.accounts).toHaveLength(2);
    expect(listed.accounts[0]?.email).toBe("sys@example.com");
    expect(listed.accounts[0]?.subtitle).toBe("ChatGPT plus");
    expect(listed.accounts[1]?.email).toBe("work@company.com");
    expect(listed.accounts[1]?.subtitle).toBe("ChatGPT pro");
    expect(listed.accounts[1]?.active).toBe(true);

    // Switch back to system-default
    store.selectAccount("codex", SYSTEM_DEFAULT_ACCOUNT_ID);
    expect(store.resolveRuntimeEnv("codex")).toEqual({});

    // Cannot delete system-default, can delete managed
    expect(() => store.deleteAccount("codex", SYSTEM_DEFAULT_ACCOUNT_ID)).toThrow();
    store.deleteAccount("codex", created.id);
    expect(store.listAccounts("codex").accounts).toHaveLength(1);
  });

  it("isolates OpenCode profiles via XDG_DATA_HOME and inspects configured providers", () => {
    const created = store.createManagedProfile("opencode", "OpenCode Alt");
    const dataRoot = store.opencodeManagedDataRoot(created.id);
    const openCodeDir = join(dataRoot, "opencode");
    writeFileSync(
      join(openCodeDir, "auth.json"),
      JSON.stringify({ openai: { type: "oauth" }, anthropic: { type: "api" } }),
      "utf8",
    );

    const summary = inspectOpenCodeDataDir(openCodeDir);
    expect(summary.signedIn).toBe(true);
    expect(summary.providers).toEqual(["openai", "anthropic"]);

    store.refreshOpenCodeAccountMetadata(created.id, true);
    const runtimeEnv = store.resolveRuntimeEnv("opencode");
    expect(runtimeEnv.XDG_DATA_HOME).toBe(dataRoot);

    const listed = store.listAccounts("opencode");
    expect(listed.activeAccountId).toBe(created.id);
    expect(listed.accounts[1]?.signedIn).toBe(true);
    expect(listed.accounts[1]?.subtitle).toContain("openai");
  });

  it("snapshots Antigravity go-keyring tokens, deduplicates by subject, and preserves unsaved native login on switch", () => {
    const agyDir = join(fakeHome, ".gemini", "antigravity-cli");
    const nativeTokenPath = join(agyDir, "antigravity-oauth-token");
    mkdirSync(agyDir, { recursive: true });

    const tokenAJson = JSON.stringify({
      access_token: "at-a",
      refresh_token: "rt-a",
      id_token: makeJwt({ sub: "google-sub-a", email: "alice@gmail.com" }),
    });
    const tokenAEncoded = `go-keyring-base64:${Buffer.from(tokenAJson, "utf8").toString("base64")}`;
    writeFileSync(nativeTokenPath, tokenAEncoded, "utf8");

    const parsedA = inspectAntigravityTokenFile(nativeTokenPath);
    expect(parsedA.signedIn).toBe(true);
    expect(parsedA.email).toBe("alice@gmail.com");

    // Save Alice twice -> deduplicated to 1 saved snapshot
    const savedA1 = store.saveCurrentAntigravitySnapshot();
    const savedA2 = store.saveCurrentAntigravitySnapshot();
    expect(savedA1?.id).toBeTruthy();
    expect(savedA2?.id).toBe(savedA1?.id);
    expect(store.listAccounts("antigravity").accounts.filter((a) => !a.isSystemDefault)).toHaveLength(1);

    // Now simulate user logging into Bob natively WITHOUT explicitly saving Bob first
    const tokenBJson = JSON.stringify({
      access_token: "at-b",
      refresh_token: "rt-b",
      id_token: makeJwt({ sub: "google-sub-b", email: "bob@gmail.com" }),
    });
    writeFileSync(nativeTokenPath, tokenBJson, "utf8");

    // Switching back to Alice must auto-preserve Bob's snapshot first, then restore Alice
    store.selectAccount("antigravity", savedA1!.id);
    expect(readFileSync(nativeTokenPath, "utf8")).toBe(tokenAEncoded);

    const afterSwitch = store.listAccounts("antigravity");
    const savedManaged = afterSwitch.accounts.filter((a) => !a.isSystemDefault);
    expect(savedManaged).toHaveLength(2);
    expect(savedManaged.map((a) => a.email).sort()).toEqual(["alice@gmail.com", "bob@gmail.com"]);
    expect(afterSwitch.activeAccountId).toBe(savedA1!.id);
  });
});

describe("HostSignInManager", () => {
  let tmpBase: string;
  let fakeHome: string;
  let store: ManagedAccountsStore;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    tmpBase = mkdtempSync(join(tmpdir(), "autumnflow-signin-test-"));
    fakeHome = join(tmpBase, "home");
    mkdirSync(fakeHome, { recursive: true });
    env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
    store = new ManagedAccountsStore({ rootDir: join(tmpBase, "accounts"), env });
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  it("runs Antigravity oauth-callback flow end-to-end: extracts link, submits callback, snapshots token, triggers reconnect", async () => {
    const fakeProc = createFakeProcess();
    const spawner = vi.fn(() => fakeProc.child);
    const onSignedIn = vi.fn(async () => {});
    const mgr = new HostSignInManager(store, spawner);

    const flow = mgr.start({
      agentId: "antigravity",
      provider: "antigravity",
      command: "agy",
      baseEnv: env,
      mode: "oauth-callback",
      accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
      onSignedIn,
    });
    expect(flow.phase).toBe("starting");
    expect(spawner).toHaveBeenCalledWith("agy", ["acp", "--login"], expect.any(Object));

    const oauthUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=st99";
    fakeProc.stdout.write(`Please open:\n${oauthUrl}\nPaste callback URL: `);
    await flushPromises();

    const waiting = mgr.getFlow("antigravity");
    expect(waiting?.phase).toBe("waiting");
    expect(waiting?.url).toBe(oauthUrl);

    // Reject invalid callback first
    expect(() => mgr.submitCode("antigravity", flow.flowId, "https://evil.example.com/?code=x")).toThrow();

    // Submit valid callback URL
    const callbackUrl = "https://antigravity.google/oauth-callback?code=4/0A-real-code&state=st99";
    const verifying = mgr.submitCode("antigravity", flow.flowId, callbackUrl);
    expect(verifying.phase).toBe("verifying");
    expect(fakeProc.stdinChunks.join("")).toBe(`${callbackUrl}\n`);

    // Simulate agy writing native token and exiting 0
    const agyDir = join(fakeHome, ".gemini", "antigravity-cli");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, "antigravity-oauth-token"),
      JSON.stringify({
        access_token: "new-at",
        refresh_token: "new-rt",
        id_token: makeJwt({ sub: "sub-new", email: "newuser@gmail.com" }),
      }),
      "utf8",
    );
    fakeProc.emitClose(0);
    await flushPromises();

    const finalFlow = mgr.getFlow("antigravity");
    expect(finalFlow?.phase).toBe("signedIn");
    expect(onSignedIn).toHaveBeenCalledWith("antigravity", "antigravity", SYSTEM_DEFAULT_ACCOUNT_ID);
    const accounts = store.listAccounts("antigravity").accounts;
    expect(accounts.some((a) => !a.isSystemDefault && a.email === "newuser@gmail.com")).toBe(true);

    mgr.dispose();
  });

  it("runs Codex device-code flow into isolated CODEX_HOME and activates profile on exit 0", async () => {
    const profile = store.createManagedProfile("codex", "Device Profile");
    const managedHome = store.codexManagedHome(profile.id);
    const fakeProc = createFakeProcess();
    const spawner = vi.fn(() => fakeProc.child);
    const onSignedIn = vi.fn(async () => {});
    const mgr = new HostSignInManager(store, spawner);

    const flow = mgr.start({
      agentId: "codex",
      provider: "codex",
      command: "codex",
      baseEnv: env,
      mode: "device-code",
      accountId: profile.id,
      onSignedIn,
    });
    expect(spawner).toHaveBeenCalledWith(
      "codex",
      ["login", "--device-auth"],
      expect.objectContaining({ CODEX_HOME: managedHome }),
    );

    fakeProc.stdout.write(
      "Open https://auth.openai.com/codex/device\nEnter this one-time code:\n  WXYZ-9876\n",
    );
    await flushPromises();

    expect(mgr.getFlow("codex")).toMatchObject({
      flowId: flow.flowId,
      phase: "waiting",
      url: "https://auth.openai.com/codex/device",
      userCode: "WXYZ-9876",
    });

    writeFileSync(
      join(managedHome, "auth.json"),
      JSON.stringify({
        tokens: {
          access_token: "dev-at",
          id_token: makeJwt({
            sub: "dev-sub",
            email: "device@openai.test",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team" },
          }),
        },
      }),
      "utf8",
    );
    fakeProc.emitClose(0);
    await flushPromises();

    expect(mgr.getFlow("codex")?.phase).toBe("signedIn");
    expect(store.getActiveAccountId("codex")).toBe(profile.id);
    expect(store.listAccounts("codex").accounts.find((a) => a.id === profile.id)?.email).toBe(
      "device@openai.test",
    );
    expect(onSignedIn).toHaveBeenCalledWith("codex", "codex", profile.id);

    mgr.dispose();
  });

  it("cancels an in-flight sign-in and kills the child process", () => {
    const fakeProc = createFakeProcess();
    const mgr = new HostSignInManager(store, () => fakeProc.child);

    const flow = mgr.start({
      agentId: "codex",
      provider: "codex",
      command: "codex",
      baseEnv: env,
      mode: "browser",
      accountId: SYSTEM_DEFAULT_ACCOUNT_ID,
      onSignedIn: async () => {},
    });

    const cancelled = mgr.cancel("codex", flow.flowId);
    expect(cancelled?.phase).toBe("cancelled");
    expect(fakeProc.killCalled).toBe(true);
    mgr.dispose();
  });
});
