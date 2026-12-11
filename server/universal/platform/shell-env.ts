/**
 * POSIX user toolchain PATH hydration for desktop GUI & standalone daemon processes.
 *
 * When Electron or a background daemon starts from a desktop launcher (macOS Finder/Dock,
 * Linux GNOME/systemd), `process.env.PATH` lacks toolchains initialized inside interactive
 * `~/.zshrc` / `~/.bashrc` (fnm, nvm, volta, mise, bun, cargo, go, Homebrew).
 *
 * Strategy:
 * 1. Synchronously discover existing user toolchain directories in deterministic priority
 *    order (< 1ms, zero subprocess overhead, zero hang risk).
 * 2. Optionally fall back to a bounded non-interactive login shell probe only when `node`
 *    is still not resolvable and probing is enabled (skipped in unit tests).
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface HydratePosixPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  /** Allow bounded `$SHELL -lc` fallback when `node` is still missing after filesystem scan. */
  readonly allowShellProbe?: boolean;
  readonly probeTimeoutMs?: number;
}

function isExistingDir(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseSemverTuple(name: string): readonly [number, number, number] {
  const cleaned = name.replace(/^v/i, "");
  const [maj = "0", min = "0", pat = "0"] = cleaned.split(".");
  return [
    Number.parseInt(maj, 10) || 0,
    Number.parseInt(min, 10) || 0,
    Number.parseInt(pat, 10) || 0,
  ];
}

function compareSemverDesc(a: string, b: string): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (tb[0] !== ta[0]) return tb[0] - ta[0];
  if (tb[1] !== ta[1]) return tb[1] - ta[1];
  return tb[2] - ta[2];
}

function listSubdirsDesc(parentDir: string): string[] {
  try {
    return fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compareSemverDesc);
  } catch {
    return [];
  }
}

function resolveFnmNodeBins(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const roots = [
    env.FNM_DIR,
    path.join(env.XDG_DATA_HOME || path.join(homeDir, ".local", "share"), "fnm"),
    path.join(homeDir, "Library", "Application Support", "fnm"),
    path.join(homeDir, ".fnm"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  const found: string[] = [];
  for (const root of roots) {
    const defaultBin = path.join(root, "aliases", "default", "bin");
    if (isExistingDir(defaultBin)) {
      found.push(defaultBin);
      continue;
    }
    const versionsDir = path.join(root, "node-versions");
    for (const ver of listSubdirsDesc(versionsDir)) {
      const candidate = path.join(versionsDir, ver, "installation", "bin");
      if (isExistingDir(candidate)) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}

function resolveNvmNodeBins(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const nvmDir = env.NVM_DIR || path.join(homeDir, ".nvm");
  const currentBin = path.join(nvmDir, "current", "bin");
  if (isExistingDir(currentBin)) {
    return [currentBin];
  }

  const versionsDir = path.join(nvmDir, "versions", "node");
  if (!isExistingDir(versionsDir)) return [];

  try {
    const aliasPath = path.join(nvmDir, "alias", "default");
    const alias = fs.readFileSync(aliasPath, "utf8").trim();
    if (alias) {
      const normalized = alias.startsWith("v") ? alias : `v${alias}`;
      const exactBin = path.join(versionsDir, normalized, "bin");
      if (isExistingDir(exactBin)) return [exactBin];
      const prefixMatch = listSubdirsDesc(versionsDir).find((v) => v === alias || v.startsWith(normalized));
      if (prefixMatch) {
        const matchedBin = path.join(versionsDir, prefixMatch, "bin");
        if (isExistingDir(matchedBin)) return [matchedBin];
      }
    }
  } catch {
    // Fall through to highest installed version.
  }

  for (const ver of listSubdirsDesc(versionsDir)) {
    const candidate = path.join(versionsDir, ver, "bin");
    if (isExistingDir(candidate)) return [candidate];
  }
  return [];
}

/**
 * Collect existing POSIX user toolchain bin directories in priority order.
 */
export function discoverPosixToolchainDirs(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") return [];

  const bunBin = path.join(env.BUN_INSTALL || path.join(homeDir, ".bun"), "bin");
  const voltaBin = path.join(env.VOLTA_HOME || path.join(homeDir, ".volta"), "bin");
  const miseShims = path.join(env.MISE_DATA_DIR || path.join(homeDir, ".local", "share", "mise"), "shims");
  const asdfShims = path.join(env.ASDF_DATA_DIR || path.join(homeDir, ".asdf"), "shims");
  const nodenvShims = path.join(env.NODENV_ROOT || path.join(homeDir, ".nodenv"), "shims");
  const cargoBin = path.join(env.CARGO_HOME || path.join(homeDir, ".cargo"), "bin");
  const goBin = path.join(env.GOPATH || path.join(homeDir, "go"), "bin");
  const optGoBin = path.join(homeDir, "opt", "go", "bin");
  const opencodeBin = path.join(homeDir, ".opencode", "bin");
  const npmGlobalBin = path.join(homeDir, ".npm-global", "bin");
  const localBin = path.join(homeDir, ".local", "bin");
  const homeBin = path.join(homeDir, "bin");
  const fnmSelf = path.join(env.XDG_DATA_HOME || path.join(homeDir, ".local", "share"), "fnm");

  const systemExtras =
    platform === "darwin"
      ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin"]
      : ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];

  const candidates = [
    bunBin,
    ...resolveFnmNodeBins(homeDir, env),
    ...resolveNvmNodeBins(homeDir, env),
    voltaBin,
    miseShims,
    asdfShims,
    nodenvShims,
    localBin,
    homeBin,
    opencodeBin,
    npmGlobalBin,
    cargoBin,
    goBin,
    optGoBin,
    fnmSelf,
    ...systemExtras,
  ];

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (isExistingDir(dir)) existing.push(dir);
  }
  return existing;
}

function hasExecutableInPath(pathValue: string, commandName: string): boolean {
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    if (isExecutableFile(path.join(dir, commandName))) return true;
  }
  return false;
}

const SHELL_PATH_MARKER = "__AF_SHELL_PATH__=";

function probeLoginShellPath(env: NodeJS.ProcessEnv, timeoutMs: number): string[] {
  const shell = env.SHELL?.trim();
  if (!shell || !path.isAbsolute(shell) || !isExecutableFile(shell)) return [];
  try {
    const res = spawnSync(shell, ["-lc", `printf '${SHELL_PATH_MARKER}%s\\n' "$PATH"`], {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status !== 0 || !res.stdout) return [];
    const lines = res.stdout.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const idx = lines[i].indexOf(SHELL_PATH_MARKER);
      if (idx !== -1) {
        const raw = lines[i].slice(idx + SHELL_PATH_MARKER.length).trim();
        return raw.split(path.delimiter).filter((dir) => path.isAbsolute(dir) && isExistingDir(dir));
      }
    }
  } catch {
    // Non-fatal fallback; deterministic scan already ran.
  }
  return [];
}

/**
 * Merge newly discovered POSIX toolchain directories into `env.PATH` (preserving order & deduplicating).
 * Returns the resulting PATH string.
 */
export function buildHydratedPosixPath(options: HydratePosixPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const currentPath = env.PATH || "";
  if (platform === "win32") return currentPath;

  const homeDir = options.homeDir ?? os.homedir();
  const discovered = discoverPosixToolchainDirs(homeDir, env, platform);

  const existingParts = currentPath.split(path.delimiter).filter(Boolean);
  const existingSet = new Set(existingParts);
  const toPrepend = discovered.filter((dir) => !existingSet.has(dir));
  let mergedParts = [...toPrepend, ...existingParts];
  let mergedPath = mergedParts.join(path.delimiter);

  const allowProbe =
    options.allowShellProbe ??
    (!env.VITEST && env.NODE_ENV !== "test" && env.ACP_SKIP_SHELL_PATH_PROBE !== "1");

  if (allowProbe && !hasExecutableInPath(mergedPath, "node")) {
    const probed = probeLoginShellPath(env, options.probeTimeoutMs ?? 1500);
    const mergedSet = new Set(mergedParts);
    const extra = probed.filter((dir) => !mergedSet.has(dir));
    if (extra.length > 0) {
      mergedParts = [...mergedParts, ...extra];
      mergedPath = mergedParts.join(path.delimiter);
    }
  }

  return mergedPath;
}

/**
 * Hydrate `process.env.PATH` in-place on POSIX hosts so desktop shells, daemons,
 * and spawned ACP agents (Codex, Claude, Antigravity, OpenCode, etc.) can always
 * resolve user-installed `node`, `bun`, and developer CLIs.
 */
export function hydrateProcessPath(options: HydratePosixPathOptions = {}): string {
  const env = options.env ?? process.env;
  const hydrated = buildHydratedPosixPath(options);
  if (hydrated && hydrated !== env.PATH) {
    env.PATH = hydrated;
  }
  return hydrated;
}
