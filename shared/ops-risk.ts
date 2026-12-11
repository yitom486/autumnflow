/**
 * Pure operational risk analyzer for ACP tool permission requests.
 *
 * Shared by both the server (`RuntimeManager`) and renderer (`InteractionPanel`)
 * so high-risk remote/system/destructive mutations always surface target host,
 * impact scope, rollback hints, and an explicit double-confirmation guardrail
 * without slowing down normal local coding workflows.
 *
 * All returned fields are strictly JSON-safe (using `null`, never `undefined`)
 * so they can be persisted directly inside Durable `PendingInteractionsDoc`.
 */

export type PermissionOpsRiskLevel = "medium" | "high";

export type PermissionOpsRisk = {
  level: PermissionOpsRiskLevel;
  actionLabel: string;
  targetHost: string | null;
  impactScope: string;
  rollbackHint: string | null;
  requiresConfirmTap: boolean;
  matchedSignals: string[];
};

export interface AnalyzePermissionOpsRiskInput {
  title: string;
  kind?: string | null;
  requestKind?: "permission" | "question" | null;
  rawInput?: unknown;
  locations?: ReadonlyArray<{ path?: unknown }> | null;
  securityWarning?: { title?: string | null; message?: string | null } | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractCommandText(rawInput: unknown): string {
  if (typeof rawInput === "string") return rawInput.trim();
  const rec = asRecord(rawInput);
  if (!rec) return "";
  for (const key of ["command", "CommandLine", "command_line", "cmd", "script"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
    if (Array.isArray(val)) {
      const joined = val.filter((v): v is string => typeof v === "string" && v.length > 0).join(" ").trim();
      if (joined) return joined;
    }
  }
  if (Array.isArray(rec.args)) {
    const prog = typeof rec.program === "string" ? rec.program : typeof rec.executable === "string" ? rec.executable : "";
    const argsStr = rec.args.filter((v): v is string => typeof v === "string").join(" ").trim();
    const combined = [prog, argsStr].filter(Boolean).join(" ").trim();
    if (combined) return combined;
  }
  return "";
}

function extractFilePathText(
  rawInput: unknown,
  locations?: ReadonlyArray<{ path?: unknown }> | null,
): string {
  const rec = asRecord(rawInput);
  if (rec) {
    for (const key of ["path", "Path", "filePath", "file_path", "TargetFile", "target_file"]) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) return val.trim();
    }
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc.path === "string" && loc.path.trim()) {
        return loc.path.trim();
      }
    }
  }
  return "";
}

function extractExplicitHost(rawInput: unknown): string | null {
  const rec = asRecord(rawInput);
  if (!rec) return null;
  for (const key of ["host", "targetHost", "hostname", "server", "remote"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 80);
  }
  return null;
}

function extractTargetHostFromCommand(cmd: string): string | null {
  // Match `ssh [flags] [user@]host`
  const sshMatch = cmd.match(
    /\bssh\b(?:\s+-(?:[46AaCfGgKkMNnqsTtVvXxYy]+|[BbcDEeFIiJLlmOopQRSWw]\s+\S+))*\s+([A-Za-z0-9._@-]+)/,
  );
  if (sshMatch?.[1] && !sshMatch[1].startsWith("-")) {
    return sshMatch[1].slice(0, 80);
  }
  // Match `kubectl --context <ctx>`
  const kubeMatch = cmd.match(/\bkubectl\b[^|;&]*--context(?:=|\s+)([A-Za-z0-9._:/-]+)/);
  if (kubeMatch?.[1]) {
    return `k8s:${kubeMatch[1].slice(0, 64)}`;
  }
  // Match `docker -H <host>`
  const dockerHost = cmd.match(/\bdocker\b[^|;&]*-H(?:=|\s+)([A-Za-z0-9._:/@-]+)/);
  if (dockerHost?.[1]) {
    return `docker:${dockerHost[1].slice(0, 64)}`;
  }
  // Match `rsync ... host:path` or `scp ... host:path`
  const syncMatch = cmd.match(/\b(?:scp|rsync)\b[^|;&]*\s([A-Za-z0-9._@-]+):[^\s]+/);
  if (syncMatch?.[1] && !syncMatch[1].startsWith("-")) {
    return syncMatch[1].slice(0, 80);
  }
  return null;
}

function extractSystemdUnits(cmd: string): string[] {
  const m = cmd.match(
    /\bsystemctl\b(?:\s+--user)?\s+(?:restart|stop|reload|start|disable|enable|mask)\s+([^\n|;&]+)/,
  );
  if (!m?.[1]) return [];
  return m[1]
    .trim()
    .split(/\s+/)
    .filter((tok) => tok && !tok.startsWith("-"))
    .slice(0, 4);
}

/**
 * Analyze a pending ACP tool permission request for operational risk.
 * Returns `null` for standard local development actions or user questions.
 */
export function analyzePermissionOpsRisk(
  input: AnalyzePermissionOpsRiskInput,
): PermissionOpsRisk | null {
  if (input.requestKind === "question") return null;

  const cmd = extractCommandText(input.rawInput);
  const filePath = extractFilePathText(input.rawInput, input.locations);
  const combined = [input.title, cmd, filePath].filter(Boolean).join("\n");
  const targetHost =
    extractExplicitHost(input.rawInput) ?? (cmd ? extractTargetHostFromCommand(cmd) : null);

  // 1. Destructive filesystem / database / git history rewrite
  const destructiveSignal =
    (/\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)\b/i.test(cmd) && "rm -rf") ||
    (/\b(?:mkfs|dd\s+if=|wipefs|shred)\b/i.test(cmd) && "disk-wipe") ||
    (/\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i.test(cmd) && "sql-drop") ||
    (/\bgit\s+(?:push\s+(?:--force|-f)\b|reset\s+--hard\b|clean\s+-[a-z]*f[a-z]*d|clean\s+-[a-z]*d[a-z]*f)/i.test(cmd) &&
      "git-destructive") ||
    (/\bchmod\s+-R\s+777\s+\//i.test(cmd) && "chmod-root") ||
    null;

  if (destructiveSignal) {
    return {
      level: "high",
      actionLabel: "破坏性删除 / 强制覆盖",
      targetHost,
      impactScope: targetHost
        ? `远端主机 ${targetHost} 上的文件或数据可能不可逆丢失`
        : "本地或目标仓库的数据可能不可逆丢失",
      rollbackHint: "操作不可逆，执行前请核对路径、目标分支并确认已有备份",
      requiresConfirmTap: true,
      matchedSignals: [destructiveSignal, ...(targetHost ? [`host:${targetHost}`] : [])],
    };
  }

  // 2. Service lifecycle / container / cluster / firewall / host power mutation
  const units = extractSystemdUnits(cmd);
  const serviceSignal =
    (units.length > 0 && `systemctl:${units.join(",")}`) ||
    (/\bsystemctl\b(?:\s+--user)?\s+(?:restart|stop|reload|disable|mask)\b/i.test(cmd) && "systemctl") ||
    (/\b(?:docker|podman)\b[^|;&]*\b(?:compose\s+(?:down|restart|up\s+-d)|restart|stop|rm|kill)\b/i.test(cmd) &&
      "container-lifecycle") ||
    (/\bkubectl\b[^|;&]*\b(?:apply|delete|rollout|scale|patch|drain|cordon)\b/i.test(cmd) && "kubectl-mutate") ||
    (/\b(?:caddy|nginx|haproxy|freeswitch|fs_cli)\b[^|;&]*(?:reload|restart|stop|shutdown)/i.test(cmd) &&
      "daemon-reload") ||
    (/\b(?:reboot|shutdown|poweroff|iptables|ufw\s+(?:delete|disable|reset|deny|allow)|kill\s+-9|pkill|killall)\b/i.test(cmd) &&
      "host-control") ||
    null;

  if (serviceSignal) {
    const scope =
      units.length > 0
        ? `服务单元：${units.join(", ")}`
        : targetHost
          ? `远端主机 ${targetHost} 运行中服务`
          : "当前主机运行中服务或进程";
    return {
      level: "high",
      actionLabel: targetHost ? "远端服务变更 / 重启" : "服务变更 / 重启",
      targetHost,
      impactScope: scope,
      rollbackHint:
        units.length > 0
          ? "变更后核对 systemctl status / journalctl；异常时恢复上一版配置并重新加载"
          : "变更后立即检查健康接口与日志，异常时回切上一版本",
      requiresConfirmTap: true,
      matchedSignals: [serviceSignal, ...(targetHost ? [`host:${targetHost}`] : [])],
    };
  }

  // 3. Privileged sudo or sensitive system/production config edits
  const isSudo = /(?:^|[;&|]\s*)sudo\b/.test(cmd);
  const isSystemConfig = /\/etc\/(?:systemd|nginx|caddy|ssh|freeswitch|hosts|fstab|crontab)/i.test(combined);
  const isSensitiveFile = /(?:^|\/)(?:Caddyfile|nginx\.conf|docker-compose[^/]*\.ya?ml|\.env(?:\.prod|\.production)?)$/i.test(
    filePath,
  );

  if (isSudo || isSystemConfig || isSensitiveFile) {
    const signals: string[] = [];
    if (isSudo) signals.push("sudo");
    if (isSystemConfig) signals.push("etc-config");
    if (isSensitiveFile) signals.push("sensitive-config");
    if (targetHost) signals.push(`host:${targetHost}`);
    return {
      level: "high",
      actionLabel: filePath ? "修改系统 / 环境关键配置" : "提权系统操作 (sudo)",
      targetHost,
      impactScope: filePath
        ? `配置文件：${filePath}`
        : targetHost
          ? `主机 ${targetHost}`
          : "系统级权限范围",
      rollbackHint: filePath
        ? "建议先保留原配置备份（git diff / .bak），校验语法后再 reload"
        : "确认命令无副作用，异常时通过历史配置或日志排查回滚",
      requiresConfirmTap: true,
      matchedSignals: signals,
    };
  }

  // 4. Explicit ACP security warning from upstream agent dialect
  if (input.securityWarning && (input.securityWarning.title || input.securityWarning.message)) {
    return {
      level: "high",
      actionLabel: input.securityWarning.title?.trim() || "安全敏感操作",
      targetHost,
      impactScope: targetHost ? `目标主机：${targetHost}` : input.title.slice(0, 100),
      rollbackHint: "请核对参数预览与安全提醒后再确认执行",
      requiresConfirmTap: true,
      matchedSignals: ["dialect-security-warning", ...(targetHost ? [`host:${targetHost}`] : [])],
    };
  }

  // 5. Remote host access (read-only / inspection) or file sync -> high/medium visibility
  if (targetHost) {
    const isMutatingSync = /\b(?:scp|rsync)\b/.test(cmd);
    return {
      level: isMutatingSync ? "high" : "medium",
      actionLabel: isMutatingSync ? "远端文件同步 / 发布" : "远端主机操作",
      targetHost,
      impactScope: isMutatingSync
        ? `同步目标：${targetHost}`
        : `连接目标：${targetHost}（建议确认命令为只读）`,
      rollbackHint: isMutatingSync
        ? "发布前确认目标目录可回滚（如原子软链或备份）"
        : null,
      requiresConfirmTap: isMutatingSync,
      matchedSignals: [isMutatingSync ? "remote-sync" : "remote-host", `host:${targetHost}`],
    };
  }

  // 6. Deployment / release / DB migration scripts -> medium visibility
  if (/\b(?:deploy|release|publish|migrate|prisma\s+migrate|wrangler\s+deploy|cf\s+deploy)\b/i.test(cmd)) {
    return {
      level: "medium",
      actionLabel: "发布 / 迁移脚本",
      targetHost: null,
      impactScope: "可能触发线上构建、静态资源同步或数据迁移",
      rollbackHint: "确认当前分支与测试通过，异常时回切上一个发布版本",
      requiresConfirmTap: false,
      matchedSignals: ["deploy-or-migrate"],
    };
  }

  return null;
}
