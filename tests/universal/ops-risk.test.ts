import { describe, expect, it } from "vitest";
import { analyzePermissionOpsRisk } from "../../shared/ops-risk";

describe("analyzePermissionOpsRisk", () => {
  it("returns null for routine local coding operations and questions", () => {
    expect(
      analyzePermissionOpsRisk({
        title: "运行单元测试",
        kind: "execute",
        rawInput: { command: "bun test tests/universal/ops-risk.test.ts" },
      }),
    ).toBeNull();

    expect(
      analyzePermissionOpsRisk({
        title: "写入组件代码",
        kind: "edit",
        rawInput: { path: "src/components/App.tsx" },
      }),
    ).toBeNull();

    expect(
      analyzePermissionOpsRisk({
        title: "是否继续清理缓存？",
        requestKind: "question",
        rawInput: { command: "rm -rf /tmp/foo" },
      }),
    ).toBeNull();
  });

  it("flags destructive shell, SQL, and git history commands as high risk with double confirm", () => {
    const rmRisk = analyzePermissionOpsRisk({
      title: "清理远端目录",
      rawInput: { command: "ssh prod-hk 'rm -rf /var/www/release'" },
    });
    expect(rmRisk).toMatchObject({
      level: "high",
      targetHost: "prod-hk",
      requiresConfirmTap: true,
    });
    expect(rmRisk?.impactScope).toContain("prod-hk");

    const gitRisk = analyzePermissionOpsRisk({
      title: "强推分支",
      rawInput: { command: "git push --force origin master" },
    });
    expect(gitRisk?.level).toBe("high");
    expect(gitRisk?.requiresConfirmTap).toBe(true);

    const sqlRisk = analyzePermissionOpsRisk({
      title: "执行 SQL",
      rawInput: { command: "psql -c 'DROP TABLE sessions;'" },
    });
    expect(sqlRisk?.level).toBe("high");
  });

  it("extracts systemd unit names, kubectl contexts, and docker remote hosts", () => {
    const systemdRisk = analyzePermissionOpsRisk({
      title: "重启网关服务",
      rawInput: { command: "ssh pse 'systemctl restart sip-gateway-freeswitch-linux caddy-freeswitch-tls.service'" },
    });
    expect(systemdRisk).toMatchObject({
      level: "high",
      targetHost: "pse",
      requiresConfirmTap: true,
    });
    expect(systemdRisk?.impactScope).toContain("sip-gateway-freeswitch-linux");
    expect(systemdRisk?.rollbackHint).toContain("systemctl status");

    const k8sRisk = analyzePermissionOpsRisk({
      title: "集群变更",
      rawInput: { command: "kubectl --context prod-ap-east rollout restart deploy/api" },
    });
    expect(k8sRisk?.level).toBe("high");
    expect(k8sRisk?.targetHost).toBe("k8s:prod-ap-east");

    const dockerRisk = analyzePermissionOpsRisk({
      title: "远端容器",
      rawInput: { command: "docker -H ssh://ops@edge-1 ps" },
    });
    expect(dockerRisk?.level).toBe("medium");
    expect(dockerRisk?.targetHost).toBe("docker:ssh://ops@edge-1");
    expect(dockerRisk?.requiresConfirmTap).toBe(false);
  });

  it("flags sudo and sensitive production config files via rawInput or locations", () => {
    const sudoRisk = analyzePermissionOpsRisk({
      title: "安装依赖",
      rawInput: { command: "sudo apt-get install -y nginx" },
    });
    expect(sudoRisk?.level).toBe("high");
    expect(sudoRisk?.requiresConfirmTap).toBe(true);

    const envRisk = analyzePermissionOpsRisk({
      title: "编辑环境变量",
      locations: [{ path: "/srv/app/.env.production" }],
    });
    expect(envRisk?.level).toBe("high");
    expect(envRisk?.impactScope).toContain(".env.production");
  });

  it("distinguishes remote sync (high) from read-only ssh inspection (medium) and deploy scripts (medium)", () => {
    const rsyncRisk = analyzePermissionOpsRisk({
      title: "同步产物",
      rawInput: { command: "rsync -avz dist/ deploy@hk-prod:/var/www/app" },
    });
    expect(rsyncRisk?.level).toBe("high");
    expect(rsyncRisk?.targetHost).toBe("deploy@hk-prod");
    expect(rsyncRisk?.requiresConfirmTap).toBe(true);

    const sshInspect = analyzePermissionOpsRisk({
      title: "查看远端日志",
      rawInput: { command: "ssh pingcode 'journalctl -u api -n 50'" },
    });
    expect(sshInspect?.level).toBe("medium");
    expect(sshInspect?.targetHost).toBe("pingcode");
    expect(sshInspect?.requiresConfirmTap).toBe(false);

    const deployRisk = analyzePermissionOpsRisk({
      title: "发布站点",
      rawInput: { command: "wrangler deploy" },
    });
    expect(deployRisk?.level).toBe("medium");
    expect(deployRisk?.requiresConfirmTap).toBe(false);
  });
});
