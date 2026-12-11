import { ensureAppHome } from "./app-paths";
import { hydrateProcessPath } from "./platform/shell-env";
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

  // Hydrate POSIX user toolchain directories (bun, fnm/nvm/volta/mise node, cargo, go, Homebrew)
  // so GUI-launched desktop hosts, daemons, and spawned ACP agents share the user's CLI toolchain.
  hydrateProcessPath();
}
