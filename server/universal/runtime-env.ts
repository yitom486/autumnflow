import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureAppHome } from "./app-paths";
import { ensureGatewayToken } from "./security";

/**
 * Shared environment bootstrap for both the HTTP gateway and the standalone
 * Chord StudioCore daemon (zero stdout side effects so CLI commands output
 * clean machine-readable JSON).
 */
export function setupEnv(): void {
  ensureAppHome();
  const token = ensureGatewayToken();
  if (!process.env.ACP_GATEWAY_TOKEN) process.env.ACP_GATEWAY_TOKEN = token;

  // On Linux / WSL, prioritize ~/.bun/bin and ~/.local/bin ahead of /mnt/c/...
  if (process.platform === "linux") {
    const home = os.homedir();
    const bunBin = path.join(home, ".bun", "bin");
    const localBin = path.join(home, ".local", "bin");
    const existing = process.env.PATH || "";
    const parts = existing.split(path.delimiter);
    const toAdd = [bunBin, localBin, "/usr/local/bin"].filter((p) => !parts.includes(p) && fs.existsSync(p));
    if (toAdd.length > 0) {
      process.env.PATH = [...toAdd, existing].join(path.delimiter);
    }
  }
}
