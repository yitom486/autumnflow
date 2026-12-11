import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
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

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

async function renderWithClient(node: React.ReactElement) {
  const qc = makeClient();
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(h(QueryClientProvider, { client: qc }, node));
    await new Promise((r) => setTimeout(r, 100));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 50));
  });
  return { el, root, qc };
}

describe("server state via TanStack Query & Chord RPC", () => {
  it("providers modal lists rows from the Chord providersRpc query", async () => {
    const { el, root } = await renderWithClient(
      h(ProvidersModal, { isOpen: true, onClose: () => {}, agentId: "codex" }),
    );
    expect(providersRpc).toHaveBeenCalledWith("codex", "list", {});
    expect(el.innerHTML).toContain("openai");
    expect(el.innerHTML).toContain("apiType");
    root.unmount();
    el.remove();
  });

  it("workspace default query resolves gateway default", async () => {
    const Probe = () => {
      const q = useWorkspaceDefaultQuery();
      return h("div", null, q.data ? `WS:${q.data.path}` : "pending");
    };
    const { el, root } = await renderWithClient(h(Probe));
    expect(el.innerHTML).toContain("WS:/repo");
    root.unmount();
    el.remove();
  });

  it("git modal lists status rows and selects the first file", async () => {
    const { el, root } = await renderWithClient(
      h(GitChangesModal, { isOpen: true, onClose: () => {}, cwd: "/repo" }),
    );
    expect(el.innerHTML).toContain("a.ts");
    expect(el.innerHTML).toContain("main");
    root.unmount();
    el.remove();
  });
});
