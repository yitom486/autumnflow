import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditPrivateKeyFile,
  clearSecretsVaultCache,
  deleteVaultPrivateKey,
  deleteVaultSecret,
  expandVaultSecretRefs,
  fixPrivateKeyFilePermissions,
  getSecretsVaultSnapshot,
  matchElevatedPrivateKeyInCommand,
  redactVaultSecrets,
  redactVaultSecretsInJson,
  resolveVaultFilePath,
  upsertVaultPrivateKey,
  upsertVaultSecret,
} from "../../server/universal/secrets-vault";
import { normalizeAcpMcpServers } from "../../server/universal/mcp-config";

describe("Encrypted Secrets & Private Key Vault", () => {
  const dirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "af-vault-test-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    clearSecretsVaultCache();
    for (const dir of dirs.splice(0)) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("encrypts secrets at rest with AES-256-GCM, never exposes plaintext in summaries, and expands secret:// references by scope", async () => {
    const vaultDir = await makeTempDir();
    const secretVal = "sk-prod-super-secret-token-99887766";
    const wsSecretVal = "ws-only-token-1122334455";

    const saved = upsertVaultSecret(
      {
        name: "cloudflare_token",
        label: "Cloudflare API",
        category: "mcp_token",
        value: secretVal,
        scope: "global",
      },
      { vaultDir },
    );

    expect(saved.name).toBe("cloudflare_token");
    expect(saved.maskedPreview).not.toContain("super-secret");
    expect(saved.maskedPreview).toMatch(/^sk-p••••7766$/);

    // On-disk ciphertext file must NOT contain plaintext secret!
    const rawOnDisk = fs.readFileSync(resolveVaultFilePath(vaultDir), "utf8");
    expect(rawOnDisk).not.toContain(secretVal);
    expect(rawOnDisk).toContain('"alg": "aes-256-gcm"');

    // Workspace-scoped override takes precedence only inside that workspace.
    upsertVaultSecret(
      {
        name: "cloudflare_token",
        label: "Workspace Token",
        category: "mcp_token",
        value: wsSecretVal,
        scope: "workspace",
        workspaceCwd: "/repo/alpha",
      },
      { vaultDir },
    );

    expect(
      expandVaultSecretRefs("Bearer secret://cloudflare_token", {
        vaultDir,
        cwd: "/repo/beta",
      }),
    ).toBe(`Bearer ${secretVal}`);
    expect(
      expandVaultSecretRefs("Bearer ${secret:cloudflare_token}", {
        vaultDir,
        cwd: "/repo/alpha",
      }),
    ).toBe(`Bearer ${wsSecretVal}`);

    // Snapshot never leaks plaintext
    const snap = getSecretsVaultSnapshot({ vaultDir });
    expect(JSON.stringify(snap)).not.toContain(secretVal);
    expect(JSON.stringify(snap)).not.toContain(wsSecretVal);

    expect(deleteVaultSecret(saved.id, { vaultDir })).toBe(true);
  });

  it("automatically redacts registered secrets in text and nested JSON outputs", async () => {
    const vaultDir = await makeTempDir();
    const token = "ghp_ExampleSecretTokenValue123456";
    upsertVaultSecret(
      {
        name: "github_pat",
        category: "api_key",
        value: token,
        scope: "global",
      },
      { vaultDir },
    );

    const textResult = redactVaultSecrets(
      `Authorization: Bearer ${token}\nstatus=200`,
      { vaultDir },
    );
    expect(textResult.text).toBe("Authorization: Bearer ***[REDACTED:github_pat]***\nstatus=200");
    expect(textResult.matchedNames).toEqual(["github_pat"]);

    const jsonResult = redactVaultSecretsInJson(
      { stdout: `leaked=${token}`, nested: [{ err: token }] },
      { vaultDir },
    );
    expect(JSON.stringify(jsonResult)).not.toContain(token);
    expect(JSON.stringify(jsonResult)).toContain("***[REDACTED:github_pat]***");
  });

  it("audits private key file permissions (0600), detects repo leakage, fixes mode, and flags admin key elevation", async () => {
    const vaultDir = await makeTempDir();
    const workspaceDir = await makeTempDir();
    const externalKey = path.join(vaultDir, "hk_production_home");
    const leakedKey = path.join(workspaceDir, "leaked.pem");
    fs.writeFileSync(externalKey, "PRIVATE KEY PLACEHOLDER", { mode: 0o644 });
    fs.writeFileSync(leakedKey, "LEAKED KEY", { mode: 0o600 });

    const savedKey = upsertVaultPrivateKey(
      {
        name: "hk_admin",
        label: "香港生产管理员私钥",
        kind: "ssh_key",
        accessLevel: "admin",
        filePath: externalKey,
        hostAlias: "pingcode",
        scope: "global",
      },
      { vaultDir, activeWorkspaceCwd: workspaceDir },
    );

    if (process.platform !== "win32") {
      expect(savedKey.audit.status).toBe("insecure_permissions");
      expect(savedKey.audit.canAutoFixPermissions).toBe(true);

      const fixed = fixPrivateKeyFilePermissions(savedKey.id, {
        vaultDir,
        activeWorkspaceCwd: workspaceDir,
      });
      expect(fixed?.audit.status).toBe("ok");
      expect(fixed?.audit.modeOctal).toBe("0600");
    }

    // Detecting a key placed inside a project repo
    const repoAudit = auditPrivateKeyFile(leakedKey, workspaceDir);
    expect(repoAudit.status).toBe("inside_workspace");

    // Admin private key triggers elevation match by path or host alias
    expect(
      matchElevatedPrivateKeyInCommand(`ssh -i ${externalKey} root@47.243.97.121 'systemctl restart api'`, {
        vaultDir,
      }),
    ).toMatchObject({ keyName: "hk_admin", hostAlias: "pingcode" });
    expect(
      matchElevatedPrivateKeyInCommand("ssh pingcode 'deploy.sh'", { vaultDir }),
    ).toMatchObject({ keyName: "hk_admin" });

    expect(deleteVaultPrivateKey(savedKey.id, { vaultDir })).toBe(true);
  });

  it("expands secret:// placeholders during MCP server normalization when AUTUMNFLOW_HOME holds the vault", async () => {
    const vaultDir = await makeTempDir();
    const prevHome = process.env.AUTUMNFLOW_HOME;
    process.env.AUTUMNFLOW_HOME = vaultDir;
    clearSecretsVaultCache();
    try {
      upsertVaultSecret({
        name: "writecard_token",
        category: "mcp_token",
        value: "tok-writecard-live-987654",
        scope: "global",
      });
      const res = normalizeAcpMcpServers({
        mcpServers: {
          writecard: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: {
              Authorization: "Bearer secret://writecard_token",
            },
          },
        },
      });
      expect(res.servers).toHaveLength(1);
      const entry = res.servers[0];
      expect("headers" in entry && entry.headers[0]?.value).toBe("Bearer tok-writecard-live-987654");
    } finally {
      if (prevHome === undefined) delete process.env.AUTUMNFLOW_HOME;
      else process.env.AUTUMNFLOW_HOME = prevHome;
      clearSecretsVaultCache();
    }
  });
});
