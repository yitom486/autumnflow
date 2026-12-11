/**
 * Persistent Chord StudioCore daemon metadata and health protocol.
 *
 * State files are mode-scoped (`daemon-dev.json` vs `daemon.json`) under
 * `<appHome>` so development and packaged desktop daemons never collide.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { RuntimeMode } from "../../shared/runtime-config";
import { resolveAppHome } from "../universal/app-paths";

export const DAEMON_PROTOCOL_VERSION = 1 as const;

export const daemonDescriptorSchema = z.object({
  protocolVersion: z.literal(DAEMON_PROTOCOL_VERSION),
  contractsFingerprint: z.string().optional(),
  pid: z.number().int().positive(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  mcpPort: z.number().int().min(0).max(65535),
  mode: z.enum(["development", "production"]),
  dbPath: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
});

export type DaemonDescriptor = z.infer<typeof daemonDescriptorSchema>;

export interface DaemonActiveWorkSummary {
  runningConversations: number[];
  activeTurns: number;
  pendingPermissions: number;
  pendingElicitations: number;
  connectedAgents: string[];
  draining?: boolean;
}

export interface DaemonHealthResponse {
  ok: true;
  protocolVersion: typeof DAEMON_PROTOCOL_VERSION;
  contractsFingerprint?: string;
  pid: number;
  host: string;
  port: number;
  mcpPort: number;
  mode: RuntimeMode;
  dbPath: string;
  startedAt: number;
  uptimeMs: number;
  activeWork: DaemonActiveWorkSummary;
}

export function resolveDaemonStatePath(mode: RuntimeMode, appHome = resolveAppHome()): string {
  const filename = mode === "development" ? "daemon-dev.json" : "daemon.json";
  return path.join(appHome, filename);
}

export function daemonHttpBaseUrl(descriptor: Pick<DaemonDescriptor, "host" | "port">): string {
  return `http://${descriptor.host}:${descriptor.port}`;
}

export function daemonChordWsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "")}/api/chord`;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    // EPERM means the process exists but belongs to another user/context.
    return code === "EPERM";
  }
}

export function readDaemonDescriptor(
  mode: RuntimeMode,
  appHome = resolveAppHome(),
): DaemonDescriptor | null {
  const filePath = resolveDaemonStatePath(mode, appHome);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = daemonDescriptorSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeDaemonDescriptor(
  descriptor: DaemonDescriptor,
  appHome = resolveAppHome(),
): string {
  fs.mkdirSync(appHome, { recursive: true });
  const filePath = resolveDaemonStatePath(descriptor.mode, appHome);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
  return filePath;
}

export function removeDaemonDescriptor(
  mode: RuntimeMode,
  expectedPid?: number,
  appHome = resolveAppHome(),
): void {
  const filePath = resolveDaemonStatePath(mode, appHome);
  if (!fs.existsSync(filePath)) return;
  if (expectedPid !== undefined) {
    const existing = readDaemonDescriptor(mode, appHome);
    if (existing && existing.pid !== expectedPid) return;
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore concurrent removal
  }
}
