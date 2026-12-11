import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Every entry point (including direct Playwright invocations) tests fresh builds,
// unless CI explicitly passes ACP_E2E_SKIP_BUILD=1 with prebuilt artifacts downloaded.
export default function globalSetup() {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  if (process.env.ACP_E2E_SKIP_BUILD === "1") {
    const hasWeb = fs.existsSync(path.join(cwd, "dist", "index.html"));
    const hasElectron = fs.existsSync(path.join(cwd, "electron-dist", "main.cjs"));
    if (hasWeb && hasElectron) {
      console.log(
        "[e2e/global-setup] Reusing prebuilt dist/ and electron-dist/ (ACP_E2E_SKIP_BUILD=1).",
      );
      return;
    }
    if (process.env.CI === "true") {
      throw new Error(
        `ACP_E2E_SKIP_BUILD=1 on CI but prebuilt build output is missing (dist/index.html=${hasWeb}, electron-dist/main.cjs=${hasElectron}).`,
      );
    }
  }

  const bun = process.platform === "win32" ? "bun.exe" : "bun";
  for (const script of ["build", "build:electron"]) {
    execFileSync(bun, ["run", script], { cwd, stdio: "inherit", windowsHide: true });
  }
}
