import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InteractionPanel } from "../../src/components/universal/InteractionPanel";
import type { PendingPermission } from "../../src/lib/universal-api";

function permission(overrides: Partial<PendingPermission> = {}): PendingPermission {
  return {
    agentId: "codex",
    sessionId: "s1",
    permissionId: "perm-1",
    toolCall: { title: "写入文件", kind: "edit" },
    options: [
      { optionId: "allow_once", name: "仅允许本次" },
      { optionId: "reject_once", name: "拒绝执行" },
    ],
    ...overrides,
  } as PendingPermission;
}

async function render(props: Partial<React.ComponentProps<typeof InteractionPanel>> = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const onRespondPermission = vi.fn();
  const onRespondElicitation = vi.fn();
  await act(async () =>
    root.render(
      <InteractionPanel
        permissions={[]}
        elicitations={[]}
        onRespondPermission={onRespondPermission}
        onRespondElicitation={onRespondElicitation}
        respondingId={null}
        {...props}
      />
    )
  );
  return { host, root, onRespondPermission, onRespondElicitation };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("interaction panel", () => {
  it("renders the pending approval as a simplified inline dialog without redundant outer chrome", async () => {
    const view = await render({ permissions: [permission()] });
    try {
      const dialog = document.querySelector('[role="dialog"]');
      expect(dialog).toBeTruthy();
      expect(dialog?.getAttribute("aria-label")).toBe("等待你的选择");
      expect(dialog?.className).toContain("max-w-[640px]");
      expect(dialog?.className).not.toContain("fixed");
      expect(dialog?.textContent).not.toContain("按 Esc 可快速取消");
      expect(dialog?.textContent).not.toContain("智能体正在等待你的选择");
      // The card is rendered above the composer in the same document.
      expect(document.body.textContent).toContain("写入文件");
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("renders nothing when the agent is not waiting for anything", async () => {
    const view = await render();
    try {
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("approves standard tool permissions in one click via beUI ToolApproval", async () => {
    const view = await render({
      permissions: [
        permission({
          options: [
            { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
            { optionId: "allow_always", name: "本会话始终允许", kind: "allow_always" },
            { optionId: "reject_once", name: "拒绝执行", kind: "reject_once" },
          ],
        }),
      ],
    });
    try {
      const allowOnce = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "仅允许本次",
      );
      const allowAlways = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "本会话始终允许",
      );
      expect(allowOnce).toBeTruthy();
      expect(allowAlways).toBeTruthy();
      await act(async () => (allowOnce as HTMLButtonElement).click());
      expect(view.onRespondPermission).toHaveBeenCalledWith(
        expect.objectContaining({ permissionId: "perm-1" }),
        "allow_once",
      );
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("renders a single reject button without duplicate cancel or dismiss controls and normalizes generic English labels", async () => {
    const view = await render({ permissions: [permission()] });
    try {
      expect(document.body.textContent).toContain("【安全授权】执行 [edit] 写入文件");
      // No top-right accidental Dismiss × button and no duplicate "拒绝" cancel button.
      expect(document.querySelector('button[aria-label="Dismiss"]')).toBeNull();
      const duplicateCancel = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "拒绝",
      );
      expect(duplicateCancel).toBeUndefined();

      const deny = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "拒绝执行",
      );
      expect(deny).toBeTruthy();
      await act(async () => (deny as HTMLButtonElement).click());
      expect(view.onRespondPermission).toHaveBeenCalledWith(
        expect.objectContaining({ permissionId: "perm-1" }),
        "reject_once",
      );
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }

    // Provider-default English labels ("Approve once" / "Cancel") localize cleanly to 2 buttons.
    const codexView = await render({
      permissions: [
        permission({
          permissionId: "perm-codex",
          options: [
            { optionId: "approved", name: "Approve once", kind: "allow_once" },
            { optionId: "abort", name: "Cancel", kind: "reject_once" },
          ],
          persistenceState: "persisted",
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        }),
      ],
    });
    try {
      const buttons = Array.from(document.querySelectorAll("button")).map((b) =>
        (b.textContent || "").trim(),
      );
      expect(buttons).toEqual(["允许一次", "拒绝"]);
      expect(document.body.textContent).toContain("跨重启保留 · 剩余 24h");
    } finally {
      await act(async () => codexView.root.unmount());
      codexView.host.remove();
    }
  });

  it("renders high-risk ops banner with target host and enforces double confirmation before approving", async () => {
    const highRiskPerm = permission({
      permissionId: "perm-high",
      toolCall: {
        title: "执行远端服务重启",
        kind: "execute",
        name: "mcp__ops__run_ssh",
        rawInput: { command: "ssh prod-hk 'systemctl restart api.service'" },
      },
      options: [
        { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
        { optionId: "reject_once", name: "拒绝执行", kind: "reject_once" },
      ],
    });
    const onTrustMcpTool = vi.fn();
    const view = await render({ permissions: [highRiskPerm], onTrustMcpTool });
    try {
      const banner = document.querySelector('[data-ops-risk="high"]');
      expect(banner).toBeTruthy();
      expect(banner?.textContent).toContain("高危运维操作");
      expect(banner?.textContent).toContain("prod-hk");
      expect(banner?.textContent).toContain("api.service");
      // High-risk commands must NOT expose one-click MCP session trust bypass
      expect(document.body.textContent).not.toContain("本会话信任并批准");

      // First approval click opens inline double-confirm bar without immediately executing
      const allowOption = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "仅允许本次",
      );
      expect(allowOption).toBeTruthy();
      await act(async () => (allowOption as HTMLButtonElement).click());
      expect(view.onRespondPermission).not.toHaveBeenCalled();

      const confirmBar = document.querySelector('[data-testid="high-risk-confirm-bar"]');
      expect(confirmBar).toBeTruthy();
      expect(confirmBar?.textContent).toContain("prod-hk");

      // Second explicit confirmation executes the approval
      const confirmBtn = Array.from(confirmBar!.querySelectorAll("button")).find((b) =>
        (b.textContent || "").includes("确认执行高危操作"),
      );
      expect(confirmBtn).toBeTruthy();
      await act(async () => (confirmBtn as HTMLButtonElement).click());
      expect(view.onRespondPermission).toHaveBeenCalledWith(
        expect.objectContaining({ permissionId: "perm-high" }),
        "allow_once",
      );
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("allows immediate rejection of high-risk requests without double confirmation", async () => {
    const highRiskPerm = permission({
      permissionId: "perm-high-reject",
      toolCall: {
        title: "破坏性清理",
        kind: "execute",
        rawInput: { command: "rm -rf /tmp/prod-data" },
      },
      options: [
        { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
        { optionId: "reject_once", name: "拒绝执行", kind: "reject_once" },
      ],
    });
    const view = await render({ permissions: [highRiskPerm] });
    try {
      const rejectOption = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "拒绝执行",
      );
      expect(rejectOption).toBeTruthy();
      await act(async () => (rejectOption as HTMLButtonElement).click());
      expect(view.onRespondPermission).toHaveBeenCalledWith(
        expect.objectContaining({ permissionId: "perm-high-reject" }),
        "reject_once",
      );
      expect(document.querySelector('[data-testid="high-risk-confirm-bar"]')).toBeNull();
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("keeps beUI ApprovalCard for structured multi-question prompts", async () => {
    const questionPerm = permission({
      permissionId: "perm-question",
      kind: "question",
      questions: [
        {
          id: "arch",
          question: "核心分层倾向采用哪种架构？",
          options: [
            { id: "hex", label: "六边形架构" },
            { id: "mvc", label: "分层 MVC" },
          ],
        },
      ],
    });
    const view = await render({ permissions: [questionPerm] });
    try {
      expect(document.body.textContent).toContain("核心分层倾向采用哪种架构");
      const choice = Array.from(document.querySelectorAll("button")).find((b) =>
        (b.textContent || "").includes("六边形架构"),
      );
      expect(choice).toBeTruthy();
      await act(async () => (choice as HTMLButtonElement).click());
      const submit = Array.from(document.querySelectorAll("button")).find((b) =>
        (b.textContent || "").includes("提交回答"),
      );
      expect(submit).toBeTruthy();
      await act(async () => (submit as HTMLButtonElement).click());
      expect(view.onRespondPermission).toHaveBeenCalledWith(
        expect.objectContaining({ permissionId: "perm-question" }),
        "allow_once",
        { answers: { arch: ["hex"] } },
      );
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });

  it("focuses the inline dialog without cancelling on Escape and preserves non-empty composer focus", async () => {
    const view = await render({ permissions: [permission({ permissionId: "perm-kbd" })] });
    try {
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
      expect(dialog).toBeTruthy();
      expect(document.activeElement).toBe(dialog);

      // Escape must never accidentally dismiss or cancel a super-persistent permission.
      await act(async () => {
        dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(view.onRespondPermission).not.toHaveBeenCalled();
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }

    // When the user is mid-sentence in a textarea, appearing permission must not yank focus away.
    const textarea = document.createElement("textarea");
    textarea.value = "正在输入排队消息";
    document.body.appendChild(textarea);
    textarea.focus();
    const view2 = await render({ permissions: [permission({ permissionId: "perm-kbd-2" })] });
    try {
      expect(document.activeElement).toBe(textarea);
    } finally {
      await act(async () => view2.root.unmount());
      view2.host.remove();
      textarea.remove();
    }
  });

  it("folds long high-risk command titles and command details to 5 lines while keeping action buttons accessible", async () => {
    const longScript = Array.from({ length: 20 }, (_, i) => `line ${i + 1}: systemctl restart svc-${i + 1}`).join("\n");
    const longCmd = Array.from({ length: 12 }, (_, i) => `echo step-${i + 1}`).join("\n");
    const perm = permission({
      permissionId: "perm-long-high",
      toolCall: {
        title: `/usr/bin/zsh -lc "${longScript}"`,
        kind: "execute",
        rawInput: { command: longCmd },
      },
      options: [
        { optionId: "allow_once", name: "仅允许本次", kind: "allow_once" },
        { optionId: "reject_once", name: "拒绝执行", kind: "reject_once" },
      ],
    });

    const view = await render({ permissions: [perm] });
    try {
      // Title should start clamped to 5 lines
      const clamped = document.querySelector('[data-clamped="true"]');
      expect(clamped).toBeTruthy();
      expect(clamped?.className).toContain("line-clamp-5");

      const titleToggle = document.querySelector('[data-testid="toggle-permission-title"]') as HTMLButtonElement;
      expect(titleToggle).toBeTruthy();
      expect(titleToggle.textContent).toContain("展开全部（共 20 行）");

      // Expand & collapse title toggle
      await act(async () => titleToggle.click());
      expect(document.querySelector('[data-clamped="false"]')).toBeTruthy();
      expect(titleToggle.textContent).toBe("收起");
      await act(async () => titleToggle.click());
      expect(document.querySelector('[data-clamped="true"]')).toBeTruthy();

      // Parameter details should start collapsed on high-risk long commands
      const detailsBtn = Array.from(document.querySelectorAll("button")).find((b) =>
        (b.textContent || "").includes("查看参数详情"),
      );
      expect(detailsBtn).toBeTruthy();
      expect(detailsBtn?.getAttribute("aria-expanded")).toBe("false");

      // Expanding details shows command folded at 5 lines
      await act(async () => (detailsBtn as HTMLButtonElement).click());
      expect(detailsBtn?.getAttribute("aria-expanded")).toBe("true");
      expect(document.body.textContent).toContain("展开全部（12 行）");

      // Approve & Deny buttons remain present and wired
      const allowBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "仅允许本次",
      );
      const denyBtn = Array.from(document.querySelectorAll("button")).find(
        (b) => (b.textContent || "").trim() === "拒绝执行",
      );
      expect(allowBtn).toBeTruthy();
      expect(denyBtn).toBeTruthy();
    } finally {
      await act(async () => view.root.unmount());
      view.host.remove();
    }
  });
});
