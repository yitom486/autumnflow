import { afterAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import ignore from "ignore";
import { handleUniversal } from "../../server/universal/routes";
import { shouldIgnoreWatchPath } from "../../server/universal/http/files";
import { authedRequest } from "../helpers/gateway-auth";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "acp-fs-")));
const root = path.join(base, "ws");
const outside = path.join(base, "outside");
fs.mkdirSync(path.join(root, "src"), { recursive: true });
fs.mkdirSync(path.join(root, ".git"));
fs.mkdirSync(path.join(root, "node_modules"));
fs.mkdirSync(outside);
fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
fs.writeFileSync(path.join(root, "README.md"), "# hi\n");
fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 0, 2]));
fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
let linked = true;
try { fs.symlinkSync(outside, path.join(root, "escape"), "dir"); } catch { linked = false; }
process.env.ACP_TRASH_DIR = path.join(base, "trash");

afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

type FsEntry = { name: string; path: string; type: string; ignored?: boolean };
type FsResponse = {
  entries: FsEntry[];
  text?: string;
  mtimeMs?: number;
  conflict?: boolean;
  trashed?: string;
  total?: number;
  truncated?: boolean;
  [key: string]: unknown;
};

const U = "http://localhost/api/universal/fs";
const q = (o: Record<string, string>) => new URLSearchParams({ cwd: root, ...o }).toString();
async function get(p: string) {
  const res = (await handleUniversal(authedRequest(`${U}${p}`, { method: "GET" })))!;
  return { status: res.status, data: (await res.json()) as FsResponse };
}
async function post(p: string, body: Record<string, unknown>) {
  const res = (await handleUniversal(authedRequest(`${U}${p}`, { method: "POST", body: JSON.stringify({ cwd: root, ...body }), headers: { "Content-Type": "application/json" } })))!;
  return { status: res.status, data: (await res.json()) as FsResponse };
}

describe("fs routes", () => {
  it("lists one directory level, dirs first, hiding .git while flagging node_modules as ignored", async () => {
    const r = await get(`/list?${q({ dir: "" })}`);
    expect(r.status).toBe(200);
    const names = r.data.entries.map((e) => e.name);
    expect(names).not.toContain(".git");
    const nm = r.data.entries.find((e) => e.name === "node_modules");
    expect(nm?.ignored).toBe(true);
    expect(r.data.entries.find((e) => e.name === "src")?.ignored).toBe(false);
    expect(names.indexOf("src")).toBeLessThan(names.indexOf("README.md"));
    const sub = await get(`/list?${q({ dir: "src" })}`);
    expect(sub.data.entries.map((e) => e.path)).toEqual(["src/a.ts"]);

    const withoutIgnored = (await get(`/list?${q({ dir: "", hideIgnored: "1" })}`)).data.entries.map((e) => e.name);
    expect(withoutIgnored).not.toContain("node_modules");
    expect(withoutIgnored).not.toContain(".git");
  });

  it("marks symlinks that leave the workspace as non-expandable", async () => {
    if (!linked) return;
    const r = await get(`/list?${q({ dir: "" })}`);
    expect(r.data.entries.find((e) => e.name === "escape")?.type).toBe("other");
    expect((await get(`/list?${q({ dir: "escape" })}`)).status).toBe(403);
    expect((await get(`/read?${q({ path: "escape/secret.txt" })}`)).status).toBe(403);
  });

  it("rejects traversal, absolute paths and dangerous roots", async () => {
    expect((await get(`/read?${q({ path: "../outside/secret.txt" })}`)).status).toBe(403);
    expect((await get(`/read?${q({ path: path.join(outside, "secret.txt") })}`)).status).toBe(400);
    expect((await get(`/list?cwd=${encodeURIComponent(path.parse(root).root)}&dir=`)).status).toBe(403);
    expect((await post("/write", { path: "../x.txt", text: "x" })).status).toBe(403);
    expect((await post("/delete", { path: "" })).status).toBe(400);
  });

  it("reads text with mtime and refuses binaries", async () => {
    const r = await get(`/read?${q({ path: "src/a.ts" })}`);
    expect(r.data.text).toBe("export const a = 1;\n");
    expect(typeof r.data.mtimeMs).toBe("number");
    expect((await get(`/read?${q({ path: "bin.dat" })}`)).status).toBe(415);
  });

  it("allows larger .ipynb files (read-only viewer) but keeps the 2MB cap for others", async () => {
    const big = JSON.stringify({ nbformat: 4, cells: [], metadata: { pad: "x".repeat(3 * 1024 * 1024) } });
    fs.writeFileSync(path.join(root, "big.ipynb"), big);
    fs.writeFileSync(path.join(root, "big.txt"), big);
    expect((await get(`/read?${q({ path: "big.ipynb" })}`)).status).toBe(200);
    expect((await get(`/read?${q({ path: "big.txt" })}`)).status).toBe(413);
    fs.rmSync(path.join(root, "big.ipynb"));
    fs.rmSync(path.join(root, "big.txt"));
  });

  it("writes with optimistic mtime check (409 on conflict, force overrides)", async () => {
    const r = await get(`/read?${q({ path: "src/a.ts" })}`);
    const mtimeMs = r.data.mtimeMs;
    if (typeof mtimeMs !== "number") throw new Error("expected mtimeMs");
    const ok = await post("/write", { path: "src/a.ts", text: "export const a = 2;\n", baseMtimeMs: mtimeMs });
    expect(ok.status).toBe(200);
    const stale = await post("/write", { path: "src/a.ts", text: "stale", baseMtimeMs: mtimeMs - 5000 });
    expect(stale.status).toBe(409);
    expect(stale.data.conflict).toBe(true);
    expect(stale.data.text).toBe("export const a = 2;\n");
    expect((await post("/write", { path: "src/a.ts", text: "forced", baseMtimeMs: 1, force: true })).status).toBe(200);
    expect(fs.readFileSync(path.join(root, "src/a.ts"), "utf8")).toBe("forced");
  });

  it("creates, renames and trashes; never touches .git", async () => {
    expect((await post("/create", { path: "docs/new.md", type: "file" })).status).toBe(200);
    expect((await post("/create", { path: "docs/new.md", type: "file" })).status).toBe(409);
    expect((await post("/create", { path: "docs/sub", type: "dir" })).status).toBe(200);
    expect((await post("/rename", { from: "docs/new.md", to: "docs/renamed.md" })).status).toBe(200);
    expect(fs.existsSync(path.join(root, "docs/renamed.md"))).toBe(true);
    const del = await post("/delete", { path: "docs/renamed.md" });
    expect(del.status).toBe(200);
    expect(fs.existsSync(path.join(root, "docs/renamed.md"))).toBe(false);
    expect(fs.existsSync(del.data.trashed as string)).toBe(true);
    expect((await post("/write", { path: ".git/config", text: "x" })).status).toBe(403);
    expect((await post("/rename", { from: "README.md", to: ".git/README.md" })).status).toBe(403);
  });

  it("streams watch events over SSE", async () => {
    const ac = new AbortController();
    const res = (await handleUniversal(authedRequest(`${U}/watch?${q({})}`, { method: "GET", signal: ac.signal })))!;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    // Keep ONE in-flight read: racing a fresh reader.read() against a timeout
    // each loop orphans the previous read, and the chunk it later resolves
    // with (e.g. the watch event) is silently dropped — flaky on slow runners.
    let pending: ReturnType<typeof reader.read> | null = null;
    const readUntil = async (pred: (s: string) => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !pred(buf)) {
        pending ??= reader.read();
        const r = await Promise.race([pending, new Promise<null>((ok) => setTimeout(() => ok(null), 200))]);
        if (!r) continue;
        pending = null;
        if (r.value) buf += dec.decode(r.value);
        if (r.done) break;
      }
      return pred(buf);
    };
    expect(await readUntil((s) => s.includes('"ready"'), 3000)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(root, "watched.txt"), "hi");
    expect(await readUntil((s) => s.includes("watched.txt"), 8000)).toBe(true);
    await reader.cancel();
    ac.abort();
  }, 15000);

  it("does not watch build/cache directories", async () => {
    // A Go/Node project's .cache can hold hundreds of thousands of files; the
    // watcher walked all of them and blocked the gateway for a minute, so the
    // tree and every open file stalled behind it.
    fs.mkdirSync(path.join(root, ".cache", "gomod"), { recursive: true });
    const ac = new AbortController();
    const res = (await handleUniversal(authedRequest(`${U}/watch?${q({})}`, { method: "GET", signal: ac.signal })))!;
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let pending: ReturnType<typeof reader.read> | null = null;
    const readUntil = async (pred: (s: string) => boolean, ms: number) => {
      const end = Date.now() + ms;
      while (Date.now() < end && !pred(buf)) {
        pending ??= reader.read();
        const r = await Promise.race([pending, new Promise<null>((ok) => setTimeout(() => ok(null), 200))]);
        if (!r) continue;
        pending = null;
        if (r.value) buf += dec.decode(r.value);
        if (r.done) break;
      }
      return pred(buf);
    };
    expect(await readUntil((s) => s.includes('"ready"'), 3000)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    fs.writeFileSync(path.join(root, ".cache", "gomod", "blob.bin"), "x");
    // Keep reading: an event that never arrives must not just sit in the pipe.
    expect(await readUntil((s) => s.includes("gomod"), 3000)).toBe(false);
    await reader.cancel();
    ac.abort();
  }, 20000);

  it("shows .gitignore'd entries dimmed by default (ignored=true), hides them on hideIgnored=1, and exposes .git on hidden=1", async () => {
    fs.writeFileSync(path.join(root, ".gitignore"), "build/\n.plan/\n*.log\nsecret.txt\n");
    fs.mkdirSync(path.join(root, "build"), { recursive: true });
    fs.mkdirSync(path.join(root, ".plan"), { recursive: true });
    fs.writeFileSync(path.join(root, "build", "out.js"), "x");
    fs.writeFileSync(path.join(root, "debug.log"), "x");
    fs.writeFileSync(path.join(root, "secret.txt"), "x");
    fs.writeFileSync(path.join(root, "keep.ts"), "x");

    const defaultEntries = (await get(`/list?${q({ dir: "" })}`)).data.entries;
    const byName = new Map(defaultEntries.map((e) => [e.name, e]));
    expect(byName.get("build")?.ignored).toBe(true);
    expect(byName.get(".plan")?.ignored).toBe(true);
    expect(byName.get("debug.log")?.ignored).toBe(true);
    expect(byName.get("secret.txt")?.ignored).toBe(true);
    expect(byName.get("keep.ts")?.ignored).toBe(false);
    expect(byName.has(".git")).toBe(false);

    const filtered = (await get(`/list?${q({ dir: "", hideIgnored: "1" })}`)).data.entries.map((e) => e.name);
    expect(filtered).not.toContain("build");
    expect(filtered).not.toContain(".plan");
    expect(filtered).not.toContain("debug.log");
    expect(filtered).not.toContain("secret.txt");
    expect(filtered).toContain("keep.ts");

    const all = (await get(`/list?${q({ dir: "", hidden: "1" })}`)).data.entries.map((e) => e.name);
    expect(all).toContain(".git");
    expect(all).toContain("build");
    fs.rmSync(path.join(root, ".gitignore"));
    fs.rmSync(path.join(root, "build"), { recursive: true, force: true });
    fs.rmSync(path.join(root, ".plan"), { recursive: true, force: true });
    fs.rmSync(path.join(root, "debug.log"), { force: true });
    fs.rmSync(path.join(root, "secret.txt"), { force: true });
    fs.rmSync(path.join(root, "keep.ts"), { force: true });
  });

  it("reports when a directory had more entries than it returns", async () => {
    const many = path.join(root, "many");
    fs.mkdirSync(many, { recursive: true });
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(many, `f${i}.txt`), "x");
    const r = await get(`/list?${q({ dir: "many" })}`);
    expect(r.data.total).toBeGreaterThanOrEqual(12);
    expect(r.data.truncated).toBe(false); // 12 条远不到上限
    fs.rmSync(many, { recursive: true, force: true });
  });

  it("requires the gateway token", async () => {
    const res = (await handleUniversal(new Request(`${U}/list?${q({ dir: "" })}`)))!;
    expect(res.status).toBe(401);
  });

  it("serves raw binary/rich files with safe MIME headers and blocks escapes", async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
    fs.writeFileSync(path.join(root, "diagram.png"), pngBytes);
    fs.writeFileSync(path.join(root, "report.html"), "<h1>Report</h1>");

    const pngRes = (await handleUniversal(authedRequest(`${U}/raw?${q({ path: "diagram.png" })}`, { method: "GET" })))!;
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pngRes.headers.get("x-file-size")).toBe(String(pngBytes.byteLength));
    expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(pngBytes);

    const htmlRes = (await handleUniversal(authedRequest(`${U}/raw?${q({ path: "report.html" })}`, { method: "GET" })))!;
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");

    expect((await handleUniversal(authedRequest(`${U}/raw?${q({ path: "../outside/secret.txt" })}`, { method: "GET" })))!.status).toBe(403);
    expect((await handleUniversal(authedRequest(`${U}/raw?${q({ path: path.join(outside, "secret.txt") })}`, { method: "GET" })))!.status).toBe(400);
    if (linked) {
      expect((await handleUniversal(authedRequest(`${U}/raw?${q({ path: "escape/secret.txt" })}`, { method: "GET" })))!.status).toBe(403);
    }
    expect((await handleUniversal(new Request(`${U}/raw?${q({ path: "diagram.png" })}`)))!.status).toBe(401);

    fs.rmSync(path.join(root, "diagram.png"));
    fs.rmSync(path.join(root, "report.html"));
  });

  it("supports 2GB-style chunk reading with UTF-8 CJK alignment, streaming search, Range preview mount, and HTML slice preview", async () => {
    const htmlDir = path.join(root, "HTML", "texts");
    fs.mkdirSync(htmlDir, { recursive: true });
    const rows = Array.from(
      { length: 800 },
      (_, i) => `<div class="msg">第${i}条聊天记录：你好世界 TARGET_${i === 650 ? "NEEDLE" : "OK"} <img src="../avatars/a.png" /></div>\n`,
    ).join("");
    const largeHtml = `<!DOCTYPE html><html><head><style>.msg{color:red}</style></head><body class="chat">\n${rows}</body></html>`;
    fs.writeFileSync(path.join(htmlDir, "chat.html"), largeHtml, "utf8");

    // 1. /stat returns fast metadata
    const st = await get(`/stat?${q({ path: "HTML/texts/chat.html" })}`);
    expect(st.status).toBe(200);
    expect(st.data.binary).toBe(false);
    expect(typeof st.data.size).toBe("number");
    expect((st.data.size as number) > 40_000).toBe(true);

    // 2. /chunk reads UTF-8 aligned windows cleanly mid-file without garbling CJK characters
    const midChunk = await get(`/chunk?${q({ path: "HTML/texts/chat.html", offset: "10001", length: "8192" })}`);
    expect(midChunk.status).toBe(200);
    expect(midChunk.data.hasPrev).toBe(true);
    expect(midChunk.data.hasNext).toBe(true);
    expect(String(midChunk.data.text)).not.toContain("\uFFFD");
    expect(String(midChunk.data.text)).toContain("聊天记录");

    // 3. /search-file finds matches on disk and returns exact byte offset
    const searched = await get(`/search-file?${q({ path: "HTML/texts/chat.html", q: "TARGET_NEEDLE" })}`);
    expect(searched.status).toBe(200);
    const matches = searched.data.matches as Array<{ offset: number; snippet: string }>;
    expect(matches).toHaveLength(1);
    expect(matches[0]!.snippet).toContain("TARGET_NEEDLE");
    expect(matches[0]!.offset).toBeGreaterThan(20_000);

    // 4. /mount + /preview/:token/* serves with HTTP 206 Partial Content Range streaming and rejects escapes / bad tokens
    const mounted = await post("/mount", {});
    expect(mounted.status).toBe(200);
    const mountToken = String(mounted.data.mountToken);
    expect(mountToken).toMatch(/^[a-f0-9]{64}$/);

    const rangeRes = (await handleUniversal(
      new Request(`${U}/preview/${mountToken}/HTML/texts/chat.html`, {
        method: "GET",
        headers: { host: "127.0.0.1:25005", range: "bytes=0-31" },
      }),
    ))!;
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toMatch(/^bytes 0-31\//);
    expect(await rangeRes.text()).toBe(largeHtml.slice(0, 32));

    // Reject invalid token & traversal
    const badTokenRes = (await handleUniversal(
      new Request(`${U}/preview/${"0".repeat(64)}/HTML/texts/chat.html`, {
        method: "GET",
        headers: { host: "127.0.0.1:25005" },
      }),
    ))!;
    expect(badTokenRes.status).toBe(401);

    // 5. /preview-slice/:token/* preserves <head> CSS, injects <base>, and slices cleanly at block boundaries
    const sliceRes = (await handleUniversal(
      new Request(
        `${U}/preview-slice/${mountToken}/HTML/texts/chat.html?offset=${matches[0]!.offset - 2048}&length=32768`,
        { method: "GET", headers: { host: "127.0.0.1:25005" } },
      ),
    ))!;
    expect(sliceRes.status).toBe(200);
    const sliceHtml = await sliceRes.text();
    expect(sliceHtml).toContain(`<base href="/api/universal/fs/preview/${mountToken}/HTML/texts/" />`);
    expect(sliceHtml).toContain(".msg{color:red}");
    expect(sliceHtml).toContain("TARGET_NEEDLE");
    expect(sliceHtml).toContain('<body class="chat">');

    fs.rmSync(path.join(root, "HTML"), { recursive: true, force: true });
  });

  it("watch filter skips recursive cache/gitignored interiors without swallowing top-level dir creation", () => {
    const ig = ignore().add(".env\n.plan/\n");
    // .git and anything inside .git are always ignored
    expect(shouldIgnoreWatchPath(root, path.join(root, ".git"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, ".git", "HEAD"), ig)).toBe(true);
    // Top-level cache/dot directories & gitignored entries must NOT be swallowed so FileTree refreshes live
    expect(shouldIgnoreWatchPath(root, path.join(root, ".ruff_cache"), ig)).toBe(false);
    expect(shouldIgnoreWatchPath(root, path.join(root, "node_modules"), ig)).toBe(false);
    expect(shouldIgnoreWatchPath(root, path.join(root, "dist"), ig)).toBe(false);
    expect(shouldIgnoreWatchPath(root, path.join(root, ".env"), ig)).toBe(false);
    expect(shouldIgnoreWatchPath(root, path.join(root, ".plan"), ig)).toBe(false);
    // Heavy interiors of cache & gitignored dirs remain skipped to protect gateway performance
    expect(shouldIgnoreWatchPath(root, path.join(root, ".ruff_cache", "0.8.0", "cache"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, "node_modules", "pkg", "index.js"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, "dist", "bundle.js"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, ".plan", "notes.md"), ig)).toBe(true);
    // Normal workspace files are watched
    expect(shouldIgnoreWatchPath(root, path.join(root, "src", "a.ts"), ig)).toBe(false);
    // Ephemeral WAL/SHM/swap files and heavy tool interiors (.opencode) are ignored
    expect(shouldIgnoreWatchPath(root, path.join(root, "state.sqlite-wal"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, "state.db-shm"), ig)).toBe(true);
    expect(shouldIgnoreWatchPath(root, path.join(root, ".opencode", "cache", "tmp.json"), ig)).toBe(true);

    // Nested .gitignore rules inside monorepo subpackages also suppress generated interiors
    const pkgDir = path.join(root, "packages", "demo");
    fs.mkdirSync(path.join(pkgDir, "gen-out"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, ".gitignore"), "gen-out/\n*.log\n");
    try {
      expect(shouldIgnoreWatchPath(root, path.join(pkgDir, "gen-out", "artifact.js"), ig)).toBe(true);
      expect(shouldIgnoreWatchPath(root, path.join(pkgDir, "debug.log"), ig)).toBe(true);
      expect(shouldIgnoreWatchPath(root, path.join(pkgDir, "index.ts"), ig)).toBe(false);
    } finally {
      fs.rmSync(path.join(root, "packages"), { recursive: true, force: true });
    }
  });
});
