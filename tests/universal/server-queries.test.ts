import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement as h } from "react";
import { cleanupTestRoots, createTestRoot, waitForText } from "../helpers/react-root";
import { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const { providersRpc } = vi.hoisted(() => ({
  providersRpc: vi.fn(),
}));

vi.mock("@/lib/universal-api", async (original) => ({
  ...(await original<typeof import("@/lib/universal-api")>()),
  providersRpc,
}));

const { ProvidersModal } = await import("@/components/universal/ProvidersModal");
const { GitChangesModal } = await import("@/components/universal/GitChangesModal");
const { useWorkspaceDefaultQuery } = await import("@/lib/acp-queries");

const realFetch = globalThis.fetch;

beforeEach(() => {
  providersRpc.mockReset();
  providersRpc.mockResolvedValue({
    providers: [
      {
        providerId: "openai",
        supported: ["openai"],
        required: true,
        current: { apiType: "openai", baseUrl: "", headers: {} },
      },
    ],
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = url;
    const json = (data: unknown) => ({ ok: true, json: async () => data }) as unknown as Response;
    if (u === "/api/universal/workspace/default") return json({ ok: true, path: "/repo", name: "repo" });
    if (u.includes("/git/status")) {
      return json({
        ok: true,
        repo: "/repo",
        branch: "main",
        files: [{ path: "a.ts", status: "M", staged: false }],
      });
    }
    if (u.includes("/git/file")) {
      return json({
        ok: true,
        repo: "/repo",
        file: "a.ts",
        binary: false,
        before: "const x = 1;",
        after: "const x = 2;",
        unified: "@@ -1 +1 @@\n-const x = 1;\n+const x = 2;",
      });
    }
    throw new Error("unexpected fetch: " + u);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await cleanupTestRoots();
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

async function renderWithClient(node: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { el, root } = createTestRoot();
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, node));
  });
  return el;
}

describe("server state via TanStack Query & Chord RPC", () => {
  it("providers modal lists rows from the Chord providersRpc query", async () => {
    const el = await renderWithClient(
      h(ProvidersModal, { isOpen: true, onClose: () => {}, agentId: "codex" }),
    );
    expect(providersRpc).toHaveBeenCalledWith("codex", "list", {});
    await waitForText(el, "openai");
    expect(el.innerHTML).toContain("apiType");
  });

  it("workspace default query resolves gateway default", async () => {
    const Probe = () => {
      const q = useWorkspaceDefaultQuery();
      return h("div", null, q.data ? `WS:${q.data.path}` : "pending");
    };
    const el = await renderWithClient(h(Probe));
    await waitForText(el, "WS:/repo");
  });

  it("git modal lists status rows and selects the first file", async () => {
    const el = await renderWithClient(
      h(GitChangesModal, { isOpen: true, onClose: () => {}, cwd: "/repo" }),
    );
    await waitForText(el, "a.ts");
    expect(el.innerHTML).toContain("main");
  });
});
