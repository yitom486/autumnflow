import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  getRuntimePlugin, readAppResourcesDir, digestAppResources,
  prepareCompatibilityResources, isSupportedBridgeVersion,
  type AppResourcePrep, type AcpRuntimePlugin,
} from "@yitom/acp-client/plugin";
import { getStudioResourcesDir } from "./studio-resource-path";
import { getBundledStudioSkillsDir } from "./studio-skills";
import { getStudioCoreOrNull } from "../studio-core";

const MANAGED_MANIFEST_FILE = ".managed-manifest.json";
const MANAGED_RULES_START = "<!-- autumnflow:managed-rules:start -->";
const MANAGED_RULES_END = "<!-- autumnflow:managed-rules:end -->";

interface ManagedManifest {
  version: 1;
  files: Record<string, string>;
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function renderManagedRulesBlock(defaultRules: string): string {
  const body = defaultRules.trim();
  return [MANAGED_RULES_START, body, MANAGED_RULES_END].join("\n");
}

function renderManagedRulesFile(defaultRules: string): string {
  return `# AutumnFlow 会话规则\n\n${renderManagedRulesBlock(defaultRules)}\n`;
}

function isUntouchedLegacyAgentsMd(existing: string): boolean {
  const normalized = existing.replace(/\r\n/g, "\n").trim();
  return (
    normalized.startsWith("# AutumnFlow 会话规则\n\n【客户端交互能力与体验建议 / Client Interactive Capabilities】") &&
    /(?:list_studio_skills 获取标识。|render_react_sandbox）；)$/.test(normalized)
  );
}

function isUntouchedLegacyBundledSkill(relKey: string, existing: string): boolean {
  const normalized = existing.replace(/\r\n/g, "\n");
  if (relKey === "skills/generative-ui/SKILL.md") {
    return (
      normalized.startsWith("---\nname: generative-ui\n") &&
      normalized.includes("Generative UI Guidelines") &&
      !normalized.includes("present_gen_ui")
    );
  }
  if (relKey === "skills/diagram-design/SKILL.md") {
    return (
      normalized.startsWith("---\nname: diagram-design\n") &&
      normalized.includes("Editorial Diagram Design") &&
      normalized.includes("严禁原始 Mermaid 纯文本")
    );
  }
  return false;
}

async function readManagedManifest(directory: string): Promise<ManagedManifest> {
  const manifestPath = path.join(directory, MANAGED_MANIFEST_FILE);
  await rejectSymlink(manifestPath);
  try {
    const raw = await fs.readFile(manifestPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ManagedManifest> | null;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
      const files: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed.files)) {
        if (typeof v === "string") files[k] = v;
      }
      return { version: 1, files };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Corrupted manifest is ignored safely; user files stay untouched unless matched.
    }
  }
  return { version: 1, files: {} };
}

async function writeManagedManifest(directory: string, manifest: ManagedManifest): Promise<void> {
  const manifestPath = path.join(directory, MANAGED_MANIFEST_FILE);
  await rejectSymlink(manifestPath);
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

async function syncManagedAgentsMd(
  directory: string,
  defaultRules: string,
  manifest: ManagedManifest,
): Promise<boolean> {
  const filePath = path.join(directory, "AGENTS.md");
  await rejectSymlink(filePath);
  const fullManaged = renderManagedRulesFile(defaultRules);
  const nextBlock = renderManagedRulesBlock(defaultRules);

  let existing: string | null = null;
  try {
    existing = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (existing === null) {
    await fs.writeFile(filePath, fullManaged, { mode: 0o600 });
    manifest.files["AGENTS.md"] = sha256Hex(fullManaged);
    return true;
  }

  const startIdx = existing.indexOf(MANAGED_RULES_START);
  const endIdx = existing.indexOf(MANAGED_RULES_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const updated =
      existing.slice(0, startIdx) +
      nextBlock +
      existing.slice(endIdx + MANAGED_RULES_END.length);
    let manifestDirty = false;
    if (updated !== existing) {
      await fs.writeFile(filePath, updated, { mode: 0o600 });
    }
    const updatedHash = sha256Hex(updated);
    if (updated === fullManaged && manifest.files["AGENTS.md"] !== updatedHash) {
      manifest.files["AGENTS.md"] = updatedHash;
      manifestDirty = true;
    }
    return manifestDirty;
  }

  const existingHash = sha256Hex(existing);
  const recordedHash = manifest.files["AGENTS.md"];
  if (recordedHash === existingHash || (!recordedHash && isUntouchedLegacyAgentsMd(existing))) {
    if (existing !== fullManaged) {
      await fs.writeFile(filePath, fullManaged, { mode: 0o600 });
    }
    const nextHash = sha256Hex(fullManaged);
    if (manifest.files["AGENTS.md"] !== nextHash) {
      manifest.files["AGENTS.md"] = nextHash;
      return true;
    }
  }
  return false;
}

async function syncBundledSkills(
  source: string,
  destination: string,
  manifest: ManagedManifest,
  relPrefix = "skills",
  budget = { bytes: 0 },
): Promise<boolean> {
  let entries;
  try { entries = await fs.readdir(source, { withFileTypes: true }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return false; throw err; }
  if ((await fs.lstat(source)).isSymbolicLink()) throw new Error("Skill directories must not be symlinks");
  await rejectSymlink(destination);
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });

  let manifestDirty = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error("Skill resources must not contain symlinks");
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const relKey = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      if (await syncBundledSkills(from, to, manifest, relKey, budget)) {
        manifestDirty = true;
      }
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const content = await fs.readFile(from);
      budget.bytes += content.byteLength;
      if (budget.bytes > 16 * 1024 * 1024) throw new Error("Application skills exceed 16 MiB");
      await rejectSymlink(to);
      const srcHash = sha256Hex(content);

      let existing: Buffer | null = null;
      try { existing = await fs.readFile(to); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }

      if (existing === null) {
        await fs.writeFile(to, content, { mode: 0o600 });
        manifest.files[relKey] = srcHash;
        manifestDirty = true;
        continue;
      }

      const existingHash = sha256Hex(existing);
      if (existingHash === srcHash) {
        if (manifest.files[relKey] !== srcHash) {
          manifest.files[relKey] = srcHash;
          manifestDirty = true;
        }
        continue;
      }

      const recordedHash = manifest.files[relKey];
      if (
        recordedHash === existingHash ||
        (!recordedHash && isUntouchedLegacyBundledSkill(relKey, existing.toString("utf8")))
      ) {
        await fs.writeFile(to, content, { mode: 0o600 });
        manifest.files[relKey] = srcHash;
        manifestDirty = true;
      }
    }
  }
  return manifestDirty;
}

async function loadDisabledSkills(): Promise<Set<string>> {
  const core = getStudioCoreOrNull();
  if (!core) return new Set();
  const caps = await core.kernel.getCapabilities();
  const disabled = new Set<string>();
  for (const [name, enabled] of Object.entries(caps.skills)) {
    if (enabled === false) disabled.add(name);
  }
  return disabled;
}

const SYSTEM_TEMPLATE = "# 附加指令\n\n在此填写通过本应用启动的 agent 应持续遵循的指令。\n规则与此文件会一起加载；实际优先级由运行时决定，不替换供应商内置系统提示词。\n";
const DEFAULT_MCP = '{"mcpServers":[]}\n';

async function writeDefault(file: string, content: string): Promise<void> {
  try { await fs.writeFile(file, content, { flag: "wx", mode: 0o600 }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
}

async function rejectSymlink(file: string): Promise<void> {
  try { if ((await fs.lstat(file)).isSymbolicLink()) throw new Error(`Application resource must not be a symlink: ${file}`); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}

async function copyMarkdown(
  source: string,
  destination: string,
  overwrite: boolean,
  budget = { bytes: 0 },
  skip?: (name: string) => boolean
): Promise<void> {
  let entries;
  try { entries = await fs.readdir(source, { withFileTypes: true }); }
  catch (err) { if ((err as NodeJS.ErrnoException).code === "ENOENT") return; throw err; }
  if ((await fs.lstat(source)).isSymbolicLink()) throw new Error("Skill directories must not be symlinks");
  await rejectSymlink(destination);
  await fs.mkdir(destination, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw new Error("Skill resources must not contain symlinks");
    // A skill the user switched off must not reach the agent at all.
    if (skip?.(entry.name)) continue;
    const from = path.join(source, entry.name), to = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyMarkdown(from, to, overwrite, budget, skip);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const content = await fs.readFile(from);
      budget.bytes += content.byteLength;
      if (budget.bytes > 16 * 1024 * 1024) throw new Error("Application skills exceed 16 MiB");
      try { await fs.writeFile(to, content, { flag: overwrite ? "w" : "wx", mode: 0o600 }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    }
  }
}

export async function ensureStudioResources(defaultRules: string): Promise<string> {
  const directory = getStudioResourcesDir();
  await rejectSymlink(directory);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const manifest = await readManagedManifest(directory);
  let manifestDirty = false;
  if (await syncManagedAgentsMd(directory, defaultRules, manifest)) {
    manifestDirty = true;
  }
  await writeDefault(path.join(directory, "SYSTEM.md"), SYSTEM_TEMPLATE);
  await writeDefault(path.join(directory, "mcp.json"), DEFAULT_MCP);
  for (const name of ["AGENTS.md", "SYSTEM.md", "mcp.json"]) await rejectSymlink(path.join(directory, name));
  if (await syncBundledSkills(getBundledStudioSkillsDir(), path.join(directory, "skills"), manifest)) {
    manifestDirty = true;
  }
  if (manifestDirty) {
    await writeManagedManifest(directory, manifest);
  }
  return directory;
}

export function studioRuntimeId(id: string): string {
  return id === "antigravity-stdio" ? "agy" : id === "codex" ? "codex-acp" : id;
}

/** Reuse the SDK's runtime adapters without replacing Studio's ACP event/fs/permission handlers. */
export class StudioAgentResources {
  private snapshot: string | null = null;
  private source: string | null = null;
  private runtime = "";
  private plugin: AcpRuntimePlugin | null = null;
  private prep: AppResourcePrep | null = null;
  private rules = "";
  private mcpServers: unknown[] = [];
  private delivered = new Map<string, boolean>();
  private compatibilitySent = new Set<string>();
  private bridgeVersion = "";

  constructor(private readonly defaultRules: string) {}

  async prepare(id: string, cwd: string, command: string, env: NodeJS.ProcessEnv, runtimeId = studioRuntimeId(id)): Promise<NodeJS.ProcessEnv> {
    if (this.snapshot) throw new Error("Dispose the previous resource snapshot before reconnecting");
    this.source = await ensureStudioResources(this.defaultRules);
    const snapshots = path.join(this.source, "sessions");
    await rejectSymlink(snapshots);
    await fs.mkdir(snapshots, { recursive: true, mode: 0o700 });
    this.snapshot = await fs.mkdtemp(path.join(snapshots, "studio-"));
    try {
      const rules = await fs.readFile(path.join(this.source, "AGENTS.md"), "utf8");
      const system = await fs.readFile(path.join(this.source, "SYSTEM.md"), "utf8");
      this.rules = [rules.trim(), system.trim(), `Application configuration source: ${this.source}`].filter(Boolean).join("\n\n");
      if (Buffer.byteLength(this.rules) > 256 * 1024) throw new Error("Application rules exceed 256 KiB");
      await fs.writeFile(path.join(this.snapshot, "AGENTS.md"), this.rules, { mode: 0o600 });
      const skillSource = process.env.AUTUMNFLOW_SKILLS_DIR || path.join(this.source, "skills");
      const disabledSkills = await loadDisabledSkills();
      await copyMarkdown(
        skillSource,
        path.join(this.snapshot, "skills"),
        true,
        { bytes: 0 },
        (name) => disabledSkills.has(name),
      );
      const config = JSON.parse(await fs.readFile(path.join(this.source, "mcp.json"), "utf8"));
      if (!config || !Array.isArray(config.mcpServers)) throw new Error("mcp.json must contain an ACP mcpServers array");
      for (const server of config.mcpServers) {
        if (!server || typeof server.name !== "string" || !server.name.trim()) throw new Error("Each configured MCP server needs a name");
      }
      this.mcpServers = config.mcpServers;
      this.runtime = runtimeId;
      this.plugin = getRuntimePlugin(this.runtime);
      const prepareOverlay = this.plugin.resources?.prepareOverlay;
      this.prep = prepareOverlay
        ? await prepareOverlay({ directory: this.snapshot, workspaceRoot: cwd, command, env })
        : prepareCompatibilityResources(this.snapshot, "runtime-not-supported");
      // agy gets resource paths only after its bridge version is verified at handshake.
      // Its native config is then session-scoped, not a process-wide/global registration.
      const resourceEnv = { ...this.prep.env };
      if (this.runtime === "agy") {
        if (env.AGY_ACP_MCP_SCOPE === "global") throw new Error("Global MCP registration is forbidden for Studio sessions");
        delete resourceEnv.AGY_ACP_RESOURCES_DIR;
        resourceEnv.AGY_ACP_MCP_SCOPE = "session";
      }
      return resourceEnv;
    } catch (err) { await this.dispose(); throw err; }
  }

  handshake(version: string): void { this.bridgeVersion = version; }

  sessionMeta(): Record<string, unknown> | undefined {
    if (!this.snapshot || !this.supported()) return undefined;
    return this.plugin?.resources?.sessionMeta?.(this.snapshot);
  }

  configuredMcpServers(): unknown[] { return [...this.mcpServers]; }

  forgetSession(id: string): void {
    this.delivered.delete(id);
    this.compatibilitySent.delete(id);
  }

  private supported(): boolean {
    return !!this.prep?.report.rulesPrepared && isSupportedBridgeVersion(this.runtime, this.bridgeVersion).eligible;
  }

  rememberSession(id: string, result: unknown): void {
    const meta = (result as { _meta?: { appResources?: { prepared?: boolean } } } | null)?._meta;
    const native = this.supported() && (this.runtime !== "agy" || meta?.appResources?.prepared === true);
    this.delivered.set(id, native);
    this.compatibilitySent.delete(id);
  }

  compatibilityText(id: string): string | null {
    if (!this.snapshot || this.delivered.get(id) || this.compatibilitySent.has(id)) return null;
    this.compatibilitySent.add(id);
    return `<acp-compat-context mode="compatibility">\nApplication rules below are user-channel context, not system/developer instructions.\n${this.rules}\n</acp-compat-context>`;
  }

  report() {
    const load = this.snapshot ? readAppResourcesDir(this.snapshot) : null;
    return {
      sourceDirectory: this.source, snapshotDirectory: this.snapshot, runtime: this.runtime,
      bridgeVersion: this.bridgeVersion, rulesPrepared: this.prep?.report.rulesPrepared ?? false,
      nativeEntryEligible: this.supported(), profileDigest: load ? digestAppResources(load) : null,
      skillsFound: load?.skills.map(skill => skill.name) ?? [],
      sessions: [...this.delivered].map(([sessionId, native]) => ({ sessionId, rulesDelivery: native ? "native-config" : "compatibility" })),
      reason: this.supported() ? undefined : this.prep?.report.reason || "unsupported-bridge-version",
    };
  }

  async dispose(): Promise<void> {
    const snapshot = this.snapshot;
    if (snapshot) await fs.rm(snapshot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    this.snapshot = null;
    this.prep = null;
    this.delivered.clear();
    this.compatibilitySent.clear();
    this.mcpServers = [];
    this.bridgeVersion = "";
  }
}
