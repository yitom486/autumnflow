import { afterEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildHydratedPosixPath,
  discoverPosixToolchainDirs,
  hydrateProcessPath,
} from "../../server/universal/platform/shell-env";

describe("POSIX toolchain PATH hydration (shell-env)", () => {
  const tempDirs: string[] = [];

  const mkHome = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "af-shell-env-"));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discovers bun, fnm default node, cargo, go, opencode, and local bin on Linux", () => {
    const home = mkHome();
    const bunBin = path.join(home, ".bun", "bin");
    const fnmDefaultBin = path.join(home, ".local", "share", "fnm", "aliases", "default", "bin");
    const localBin = path.join(home, ".local", "bin");
    const cargoBin = path.join(home, ".cargo", "bin");
    const goBin = path.join(home, "go", "bin");
    const opencodeBin = path.join(home, ".opencode", "bin");

    for (const dir of [bunBin, fnmDefaultBin, localBin, cargoBin, goBin, opencodeBin]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const found = discoverPosixToolchainDirs(home, {}, "linux");
    expect(found).toContain(bunBin);
    expect(found).toContain(fnmDefaultBin);
    expect(found).toContain(localBin);
    expect(found).toContain(cargoBin);
    expect(found).toContain(goBin);
    expect(found).toContain(opencodeBin);
    // bun and fnm default node should appear ahead of generic dirs
    expect(found.indexOf(bunBin)).toBeLessThan(found.indexOf(localBin));
    expect(found.indexOf(fnmDefaultBin)).toBeLessThan(found.indexOf(localBin));
  });

  it("falls back to highest installed fnm node-version when aliases/default is absent", () => {
    const home = mkHome();
    const v20 = path.join(home, ".local", "share", "fnm", "node-versions", "v20.11.0", "installation", "bin");
    const v26 = path.join(home, ".local", "share", "fnm", "node-versions", "v26.13.1", "installation", "bin");
    fs.mkdirSync(v20, { recursive: true });
    fs.mkdirSync(v26, { recursive: true });

    const found = discoverPosixToolchainDirs(home, {}, "linux");
    expect(found).toContain(v26);
    expect(found).not.toContain(v20);
  });

  it("resolves nvm alias/default version bin when present", () => {
    const home = mkHome();
    const nvmDir = path.join(home, ".nvm");
    const v22Bin = path.join(nvmDir, "versions", "node", "v22.14.0", "bin");
    const v24Bin = path.join(nvmDir, "versions", "node", "v24.1.0", "bin");
    fs.mkdirSync(v22Bin, { recursive: true });
    fs.mkdirSync(v24Bin, { recursive: true });
    fs.mkdirSync(path.join(nvmDir, "alias"), { recursive: true });
    fs.writeFileSync(path.join(nvmDir, "alias", "default"), "22\n", "utf8");

    const found = discoverPosixToolchainDirs(home, {}, "darwin");
    expect(found).toContain(v22Bin);
    expect(found).not.toContain(v24Bin);
  });

  it("prepends missing toolchain dirs without duplicating existing PATH entries", () => {
    const home = mkHome();
    const bunBin = path.join(home, ".bun", "bin");
    const fnmBin = path.join(home, ".local", "share", "fnm", "aliases", "default", "bin");
    fs.mkdirSync(bunBin, { recursive: true });
    fs.mkdirSync(fnmBin, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      PATH: `${bunBin}${path.delimiter}/usr/bin${path.delimiter}/bin`,
    };
    const merged = hydrateProcessPath({
      platform: "linux",
      homeDir: home,
      env,
      allowShellProbe: false,
    });
    const parts = merged.split(path.delimiter);
    expect(parts.filter((p) => p === bunBin)).toHaveLength(1);
    expect(parts).toContain(fnmBin);
    expect(env.PATH).toBe(merged);
  });

  it("is a no-op on Windows", () => {
    const original = "C:\\Windows\\System32";
    expect(
      buildHydratedPosixPath({
        platform: "win32",
        env: { PATH: original },
        allowShellProbe: false,
      }),
    ).toBe(original);
  });
});
