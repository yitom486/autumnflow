/**
 * /api/universal/fs/* — 工作台文件树 + 编辑器的文件接口。
 *
 * 安全规则（与 git / workspace 路由同级，再收紧）：
 * - 所有请求都过 routes.ts 里的网关令牌校验；
 * - cwd 必须是已存在目录，且不能是文件系统根 / 系统目录（dangerousRootReason）；
 * - 目标路径一律相对 cwd 解析，realpath 后（含父目录）必须仍在 cwd 内：`..`、绝对路径、软链接逃逸都拒绝；
 * - 不允许写 / 改 / 删 `.git` 目录内的东西，不允许删除或重命名 cwd 本身；
 * - 写入带 mtime 乐观锁：客户端带上打开时的 mtimeMs，磁盘已被改动则 409；
 * - 删除进回收站（Electron 注入 shell.trashItem；否则移到 ~/.autumnflow/trash），不真删。
 */
import { Hono, type Context } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import ignore from "ignore";
import { z } from "zod";
import { dangerousRootReason, isLoopbackHost } from "../security";
import { resolveAppHome } from "../app-paths";
import { json, jsonBody } from "./shared";
import { errorMessage } from "../errors";
import {
  FS_LARGE_FILE_MAX,
  createStreamingFileResponse,
  issuePreviewMount,
  readFileChunk,
  readHtmlSlice,
  resolvePreviewMount,
  searchLargeFile,
  sniffBinary,
} from "./large-files";

export const filesRouter = new Hono();

export const FS_READ_MAX = 2 * 1024 * 1024; // 编辑器全量可编辑上限 2MB（超过自动切换 2GB 流式/分块查看）
export const FS_NOTEBOOK_MAX = 50 * 1024 * 1024; // .ipynb 带图片输出，放宽到 50MB（只读查看）
export const FS_RAW_MAX = FS_LARGE_FILE_MAX; // 流式媒体与大文件预览上限 2GB
export { FS_LARGE_FILE_MAX };
export const FS_LIST_MAX = 5000;
/** Pure VCS / OS internal metadata hidden by default (matches VS Code `files.exclude`). */
const SYSTEM_HIDDEN_NAMES = new Set([".git", ".DS_Store", "Thumbs.db"]);

/**
 * 不参与文件监听的目录：构建产物与工具缓存。
 *
 * watcher 一开就会把整棵树走一遍（每个目录一个 watcher）。只忽略
 * node_modules/.git 时，一个 Go 项目的 .cache/gomod（十几万文件）能把这次
 * 扫描拖到一分钟以上——网关是单进程，这段时间里文件树、打开文件、聊天流
 * 全排在后面，看起来就是"打不开"。
 */
const WATCH_IGNORED_DIRS = [
  "node_modules", ".git", ".cache", ".local", ".tools", ".next", ".nuxt", ".turbo",
  ".gradle", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache",
  ".ruff_cache", ".tox", ".parcel-cache", ".sass-cache", ".terraform",
  ".opencode", ".zig-cache", ".bun", ".svelte-kit", ".output", ".astro",
  ".docusaurus", "storybook-static", ".storybook-static", ".tmp",
  "dist", "build", "out", "target", "vendor", "coverage", ".nyc_output",
];
const WATCH_IGNORED_SET = new Set(WATCH_IGNORED_DIRS);
/** Ephemeral temp / WAL / editor swap / OS metadata files that should never churn the file tree or git status. */
const WATCH_NOISY_FILE_RE =
  /(?:\.acp-\d+-\d+\.tmp|\.(?:db|sqlite|sqlite3)-(?:wal|shm|journal)|\.sw[px]|~|\.tmp|\.part)$|^(?:\.DS_Store|Thumbs\.db)$/i;

type NestedIgnoreEntry = { checkedAt: number; mtimeMs: number; ig: ReturnType<typeof ignore> | null };
const nestedIgnoreCache = new Map<string, NestedIgnoreEntry>();
const NESTED_IGNORE_NEG_TTL_MS = 15_000;
const NESTED_IGNORE_CACHE_MAX = 512;

function loadNestedIgnoreSync(dirAbs: string): ReturnType<typeof ignore> | null {
  const now = Date.now();
  const cached = nestedIgnoreCache.get(dirAbs);
  if (cached && cached.ig === null && now - cached.checkedAt < NESTED_IGNORE_NEG_TTL_MS) {
    return null;
  }
  const file = path.join(dirAbs, ".gitignore");
  try {
    const st = fs.statSync(file);
    if (cached && cached.ig !== null && cached.mtimeMs === st.mtimeMs) {
      return cached.ig;
    }
    const ig = ignore().add(fs.readFileSync(file, "utf8"));
    if (nestedIgnoreCache.size >= NESTED_IGNORE_CACHE_MAX) {
      nestedIgnoreCache.clear();
    }
    nestedIgnoreCache.set(dirAbs, { checkedAt: now, mtimeMs: st.mtimeMs, ig });
    return ig;
  } catch {
    if (nestedIgnoreCache.size >= NESTED_IGNORE_CACHE_MAX) {
      nestedIgnoreCache.clear();
    }
    nestedIgnoreCache.set(dirAbs, { checkedAt: now, mtimeMs: -1, ig: null });
    return null;
  }
}

/**
 * 判断 chokidar 是否应跳过监听某个路径。
 *
 * - `.git` 及其全部后代彻底跳过（文件树默认隐藏 `.git`，且 git 内部对象高频变动）；
 * - WAL/SHM/临时交换文件直接忽略，避免数据库与编译器高频写入抖动文件树和 git status；
 * - 缓存/构建目录（`.ruff_cache`、`.cache`、`.venv`、`dist`、`node_modules`、`target`、`.opencode` 等）
 *   以及根/嵌套 `.gitignore` 命中的目录：**只跳过其内部后代路径的递归监听**，不吞掉目录/条目
 *   自身的创建与删除（`addDir`/`unlinkDir`/`add`/`unlink`），从而既避免十万级缓存
 *   文件拖慢网关，又能让 Agent 新建的隐藏/缓存/忽略目录立刻出现在文件树中。
 */
export function shouldIgnoreWatchPath(
  root: string,
  targetPath: string,
  ignoreMatcher: ReturnType<typeof ignore>,
): boolean {
  const baseName = path.basename(targetPath);
  if (WATCH_NOISY_FILE_RE.test(baseName)) return true;
  const rel = path.relative(root, targetPath).split(path.sep).join("/");
  if (!rel || rel === "." || rel.startsWith("..")) return false;
  const segments = rel.split("/").filter(Boolean);
  if (segments.length === 0) return false;

  // `.git` itself and everything beneath it are always ignored.
  if (segments.includes(".git")) return true;

  // Skip descending inside heavy cache / build / gitignored directories (including nested .gitignore),
  // while still allowing top-level addDir/unlinkDir events for the directory entry itself.
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (WATCH_IGNORED_SET.has(segments[i])) return true;
    const ancestorRel = segments.slice(0, i + 1).join("/");
    if (matchesIgnore(ignoreMatcher, ancestorRel)) return true;

    const ancestorAbs = path.join(root, ...segments.slice(0, i + 1));
    const nestedIg = loadNestedIgnoreSync(ancestorAbs);
    if (nestedIg) {
      const subSegments = segments.slice(i + 1);
      // Skip interiors of directories ignored by this nested .gitignore, as well as ignored files inside it.
      for (let j = 0; j < subSegments.length - 1; j += 1) {
        if (matchesIgnore(nestedIg, subSegments.slice(0, j + 1).join("/"))) return true;
      }
      if (subSegments.length > 0 && matchesIgnore(nestedIg, subSegments.join("/"))) {
        let isDir = false;
        try {
          isDir = fs.statSync(targetPath).isDirectory();
        } catch {
          isDir = false;
        }
        // Only swallow file-level noise or deeper interiors under nested .gitignore rules,
        // keeping direct child directory creation visible in the tree.
        if (subSegments.length > 1 || !isDir) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * 工作区的 .gitignore 规则（VS Code 的默认行为：被忽略的文件不进文件树）。
 *
 * 项目自己的 .gitignore 才是权威——.cache/、dist/、build/ 这些噪音目录通常都
 * 在里面，比我们硬编码一份名单准得多，也不用每个项目单独配。规则按 mtime 缓存，
 * 改完 .gitignore 下一个请求就生效。
 */
type IgnoreCache = { mtimeMs: number; ig: ReturnType<typeof ignore> };
const ignoreCache = new Map<string, IgnoreCache>();

async function loadIgnore(root: string): Promise<ReturnType<typeof ignore> | null> {
  const file = path.join(root, ".gitignore");
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    ignoreCache.delete(root);
    return null;
  }
  const hit = ignoreCache.get(root);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit.ig;
  const ig = ignore().add(await fs.promises.readFile(file, "utf8"));
  ignoreCache.set(root, { mtimeMs: st.mtimeMs, ig });
  return ig;
}

/**
 * 规则匹配。`build/` 这种只作用于目录的规则要带尾斜杠才命中，
 * 而条目是不是目录只有调用方知道，所以两种写法都试一遍。
 */
export function matchesIgnore(ig: ReturnType<typeof ignore>, rel: string): boolean {
  try {
    if (ig.ignores(rel)) return true;
  } catch {
    return false;
  }
  try {
    return ig.ignores(rel.endsWith("/") ? rel : rel + "/");
  } catch {
    return false;
  }
}

type TrashFn = (abs: string) => Promise<void>;
let trashImpl: TrashFn | null = null;
/** Electron 主进程注入系统回收站（shell.trashItem）。 */
export function setTrashImpl(fn: TrashFn | null) {
  trashImpl = fn;
}
async function moveToTrash(abs: string): Promise<string> {
  if (trashImpl) {
    await trashImpl(abs);
    return "system";
  }
  const dir = path.join(process.env.ACP_TRASH_DIR || path.join(resolveAppHome(), "trash"), String(Date.now()));
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(abs));
  try {
    fs.renameSync(abs, dest);
  } catch {
    fs.cpSync(abs, dest, { recursive: true });
    fs.rmSync(abs, { recursive: true, force: true });
  }
  return dest;
}

class FsError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** 解析并校验 cwd：存在、是目录、不是危险根；返回 realpath。 */
export function resolveRoot(rawCwd: string): string {
  if (!rawCwd) throw new FsError(400, "cwd 不能为空");
  const abs = path.resolve(rawCwd);
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new FsError(400, "cwd 不存在");
  }
  if (!fs.statSync(real).isDirectory()) throw new FsError(400, "cwd 不是目录");
  const bad = dangerousRootReason(real);
  if (bad) throw new FsError(403, bad);
  return real;
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 把相对路径解析到 root 内。文件可以还不存在（创建 / 写入），此时校验最近的已存在祖先的 realpath。
 */
export function resolveInside(root: string, rel: string, opts: { allowRoot?: boolean } = {}): { abs: string; rel: string } {
  if (typeof rel !== "string") throw new FsError(400, "path 无效");
  if (rel.includes("\0")) throw new FsError(400, "path 含非法字符");
  if (path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) throw new FsError(400, "path 必须是相对工作区的路径");
  const abs = path.resolve(root, rel);
  if (!inside(root, abs)) throw new FsError(403, "路径越出工作区");
  // realpath 最近的已存在祖先，防软链接逃逸
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const real = fs.realpathSync(probe);
  if (!inside(root, real)) throw new FsError(403, "路径经软链接越出工作区");
  const relOut = path.relative(root, abs).split(path.sep).join("/");
  if (!opts.allowRoot && relOut === "") throw new FsError(400, "不能对工作区根目录执行此操作");
  return { abs, rel: relOut };
}

function assertWritable(rel: string) {
  if (rel.split("/").some((seg) => seg === ".git")) throw new FsError(403, "不允许修改 .git 目录");
}

function handle(fn: (c: Context) => Promise<Response> | Response) {
  return async (c: Context) => {
    try {
      return await fn(c);
    } catch (err: unknown) {
      if (err instanceof FsError) return json({ ok: false, error: err.message }, err.status);
      const code = err && typeof err === "object" && "code" in err ? (err as { code?: unknown }).code : undefined;
      if (code === "ENOENT") return json({ ok: false, error: "文件不存在" }, 404);
      if (code === "EEXIST") return json({ ok: false, error: "目标已存在" }, 409);
      if (code === "EACCES" || code === "EPERM") return json({ ok: false, error: "没有权限" }, 403);
      console.error("[Universal] fs route failed:", err);
      return json({ ok: false, error: errorMessage(err) || "文件操作失败" }, 500);
    }
  };
}

const statOf = (abs: string) => {
  const st = fs.statSync(abs);
  return { size: st.size, mtimeMs: Math.round(st.mtimeMs) };
};

// GET /list?cwd=&dir= : 单层目录（懒加载），目录在前，按名称排序
//
// 只做一次 readdir：以前这里对每个条目还同步 stat 一次（size/mtime），而文件树
// 根本不用这两个字段——几百个条目的目录就是几百次同步 I/O，把网关的事件循环卡住。
// 同步 stat 换成异步也不划算（还是白读），索性不读。
//
// 默认仅隐藏 VCS / 系统内部元数据（.git / .DS_Store / Thumbs.db），
// 被 .gitignore 忽略的条目（如 .env、.plan/、dist/、node_modules/）默认照常返回并附带 `ignored: true`
// 由前端置灰显示（与 VS Code / Cursor / Zed 一致）；传入 ?hideIgnored=1 可按需过滤忽略项，?hidden=1 连 .git 一并显示。
filesRouter.get("/list", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("dir") || "", { allowRoot: true });
  const st = await fs.promises.stat(abs);
  if (!st.isDirectory()) throw new FsError(400, "dir 不是目录");
  const showSystemHidden = c.req.query("hidden") === "1";
  const hideIgnored = c.req.query("hideIgnored") === "1";
  // Resolve one consistent ignore snapshot per listing, including its mtime check.
  const [dirents, matcher] = await Promise.all([
    fs.promises.readdir(abs, { withFileTypes: true }),
    loadIgnore(root),
  ]);
  const entries: Array<{
    name: string;
    path: string;
    type: "file" | "dir" | "other";
    symlink: boolean;
    ignored: boolean;
  }> = [];
  for (const e of dirents) {
    if (!showSystemHidden && SYSTEM_HIDDEN_NAMES.has(e.name)) continue;
    const childAbs = path.join(abs, e.name);
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    const ignored =
      e.name === "node_modules" ||
      SYSTEM_HIDDEN_NAMES.has(e.name) ||
      (matcher !== null && matchesIgnore(matcher, childRel));
    if (hideIgnored && ignored) continue;
    const isLink = e.isSymbolicLink();
    let type: "file" | "dir" | "other" = e.isDirectory() ? "dir" : e.isFile() ? "file" : "other";
    if (isLink) {
      try {
        const real = await fs.promises.realpath(childAbs);
        // 指向工作区外的软链接不可展开
        if (!inside(root, real)) type = "other";
        else type = (await fs.promises.stat(real)).isDirectory() ? "dir" : "file";
      } catch {
        type = "other";
      }
    }
    entries.push({ name: e.name, path: childRel, type, symlink: isLink, ignored });
  }
  entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : b.type === "dir" ? 1 : 0));
  return json({
    ok: true,
    root,
    dir: rel,
    entries: entries.slice(0, FS_LIST_MAX),
    total: entries.length,
    truncated: entries.length > FS_LIST_MAX,
  });
}));

// GET /read?cwd=&path= : 文本内容 + mtime（编辑器打开 / 冲突检测用）
filesRouter.get("/read", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("path") || "");
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  const max = /\.ipynb$/i.test(rel) ? FS_NOTEBOOK_MAX : FS_READ_MAX;
  if (st.size > max) {
    return json(
      {
        ok: false,
        error: `文件超过 ${max / 1024 / 1024}MB，暂不支持全量编辑（请使用流式/分块大文件视图打开）`,
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        largeFile: st.size <= FS_LARGE_FILE_MAX,
        maxLargeSize: FS_LARGE_FILE_MAX,
      },
      413,
    );
  }
  const buf = await fs.promises.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) return json({ ok: false, error: "二进制文件不支持在编辑器中打开", binary: true }, 415);
  return json({ ok: true, path: rel, text: buf.toString("utf8"), size: st.size, mtimeMs: Math.round(st.mtimeMs) });
}));

// GET /stat?cwd=&path= : 毫秒级文件元数据 + 8KB 二进制嗅探（用于判断是否走 2GB 流式/分块视图）
filesRouter.get("/stat", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("path") || "");
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  const binary = await sniffBinary(abs, st.size);
  return json({
    ok: true,
    path: rel,
    size: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    binary,
    mimeType: mimeTypeForPath(rel),
    maxLargeSize: FS_LARGE_FILE_MAX,
  });
}));

// GET /chunk?cwd=&path=&offset=&length=&alignLines= : 2GB 大文本/JSONL/JSON/MD/HTML 源码分块流式读取
filesRouter.get("/chunk", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("path") || "");
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  if (st.size > FS_LARGE_FILE_MAX) {
    return json({ ok: false, error: "文件超过 2GB 上限，请使用系统应用打开", size: st.size }, 413);
  }
  const offset = Number(c.req.query("offset") || "0");
  const length = Number(c.req.query("length") || "131072");
  const alignLines = c.req.query("alignLines") !== "0";
  const chunk = await readFileChunk(abs, st, {
    offset: Number.isFinite(offset) ? offset : 0,
    length: Number.isFinite(length) && length > 0 ? length : undefined,
    alignLines,
  });
  return json({ ok: true, path: rel, ...chunk });
}));

// GET /search-file?cwd=&path=&q=&offset=&limit=&caseSensitive= : 2GB 磁盘流式全文检索
filesRouter.get("/search-file", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("path") || "");
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  if (st.size > FS_LARGE_FILE_MAX) {
    return json({ ok: false, error: "文件超过 2GB 上限", size: st.size }, 413);
  }
  const q = c.req.query("q") || "";
  if (!q.trim()) return json({ ok: true, path: rel, matches: [], scannedBytes: 0, totalBytes: st.size, truncated: false, nextOffset: null });
  const startOffset = Number(c.req.query("offset") || "0");
  const limit = Number(c.req.query("limit") || "50");
  const caseSensitive = c.req.query("caseSensitive") === "1";
  const res = await searchLargeFile(abs, st, {
    query: q,
    startOffset: Number.isFinite(startOffset) ? startOffset : 0,
    limit: Number.isFinite(limit) ? limit : 50,
    caseSensitive,
  });
  return json({ ok: true, path: rel, ...res });
}));

const mountBody = z.object({ cwd: z.string() });
// POST /mount : 为已鉴权工作区签发只读 256-bit 预览挂载令牌（用于原生流式 HTML / 媒体 / 相对子资源加载）
filesRouter.post("/mount", jsonBody(mountBody), handle((c) => {
  const b = c.get("body") as z.infer<typeof mountBody>;
  const root = resolveRoot(b.cwd);
  const mountToken = issuePreviewMount(root);
  return json({ ok: true, mountToken, root });
}));

function assertPreviewLoopback(c: Context): void {
  const host = (c.req.header("host") || "").trim().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (host && !isLoopbackHost(host)) {
    throw new FsError(403, "预览流仅限本机回环地址访问");
  }
}

function decodeRelPath(rawWildcard: string): string {
  const stripped = rawWildcard.replace(/^\/+/, "");
  try {
    return stripped
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    throw new FsError(400, "路径编码无效");
  }
}

// GET|HEAD /preview/:mountToken/* : 2GB 零缓冲原生流式与 HTTP 206 Range 静态挂载（HTML + 相对图片/音视频/样式/PDF）
const handlePreviewServe = handle(async (c) => {
  assertPreviewLoopback(c);
  const mountToken = c.req.param("mountToken") || "";
  const root = resolvePreviewMount(mountToken);
  if (!root) throw new FsError(401, "预览挂载令牌无效或已过期");
  const pathname = new URL(c.req.url).pathname;
  const prefix = `/api/universal/fs/preview/${mountToken}/`;
  const idx = pathname.indexOf(prefix);
  if (idx < 0) throw new FsError(400, "缺少文件路径");
  const relRaw = decodeRelPath(pathname.slice(idx + prefix.length));
  const { abs } = resolveInside(root, relRaw);
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  if (st.size > FS_LARGE_FILE_MAX) {
    return json({ ok: false, error: "文件超过 2GB 预览上限", size: st.size }, 413);
  }
  const mime = mimeTypeForPath(relRaw);
  return createStreamingFileResponse(abs, st, mime, {
    rangeHeader: c.req.header("range"),
    headOnly: c.req.method === "HEAD",
    extraHeaders: {
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Access-Control-Allow-Origin": "*",
    },
  });
});

filesRouter.get("/preview/:mountToken/*", handlePreviewServe);
filesRouter.on("HEAD", "/preview/:mountToken/*", handlePreviewServe);

// GET /preview-slice/:mountToken/*?offset=&length= : 100MB~2GB 超大 HTML 分段极速预览（保留原 head CSS + base 相对资源）
filesRouter.get("/preview-slice/:mountToken/*", handle(async (c) => {
  assertPreviewLoopback(c);
  const mountToken = c.req.param("mountToken") || "";
  const root = resolvePreviewMount(mountToken);
  if (!root) throw new FsError(401, "预览挂载令牌无效或已过期");
  const pathname = new URL(c.req.url).pathname;
  const prefix = `/api/universal/fs/preview-slice/${mountToken}/`;
  const idx = pathname.indexOf(prefix);
  if (idx < 0) throw new FsError(400, "缺少文件路径");
  const relRaw = decodeRelPath(pathname.slice(idx + prefix.length));
  const { abs, rel } = resolveInside(root, relRaw);
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  if (st.size > FS_LARGE_FILE_MAX) {
    return json({ ok: false, error: "文件超过 2GB 预览上限", size: st.size }, 413);
  }
  const offset = Number(c.req.query("offset") || "0");
  const length = Number(c.req.query("length") || "262144");
  const sliced = await readHtmlSlice(abs, st, {
    mountToken,
    relPath: rel,
    offset: Number.isFinite(offset) ? offset : 0,
    length: Number.isFinite(length) && length > 0 ? length : undefined,
  });
  return new Response(sliced.html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "cross-origin",
      "X-Slice-Start": String(sliced.sliceStart),
      "X-Slice-End": String(sliced.sliceEnd),
      "X-Body-Start": String(sliced.bodyStart),
      "X-File-Size": String(sliced.size),
      "X-File-Mtime": String(sliced.mtimeMs),
    },
  });
}));

const RAW_MIME_MAP: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml; charset=utf-8",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  jsonl: "application/x-ndjson; charset=utf-8",
  ndjson: "application/x-ndjson; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  opus: "audio/opus",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
};

function mimeTypeForPath(rel: string): string {
  const ext = rel.split(".").pop()?.toLowerCase() ?? "";
  return RAW_MIME_MAP[ext] ?? "application/octet-stream";
}

// GET /raw?cwd=&path= : 二进制/富媒体原始文件流（支持 HTTP Range，零缓冲流式输出至 2GB）
filesRouter.get("/raw", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const { abs, rel } = resolveInside(root, c.req.query("path") || "");
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new FsError(400, "不是文件");
  const inlineMaxRaw = Number(c.req.query("inlineMax") || "0");
  if (Number.isFinite(inlineMaxRaw) && inlineMaxRaw > 0 && st.size > inlineMaxRaw) {
    return json(
      {
        ok: false,
        error: "文件较大，自动切换为流式预览",
        size: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        mimeType: mimeTypeForPath(rel),
        largeFile: st.size <= FS_LARGE_FILE_MAX,
      },
      413,
    );
  }
  if (st.size > FS_RAW_MAX) {
    return json({ ok: false, error: `文件超过 ${Math.round(FS_RAW_MAX / 1024 / 1024)}MB，暂不支持在应用内预览`, size: st.size }, 413);
  }
  const mime = mimeTypeForPath(rel);
  return createStreamingFileResponse(abs, st, mime, {
    rangeHeader: c.req.header("range"),
    headOnly: false,
  });
}));

const writeBody = z.object({
  cwd: z.string(),
  path: z.string(),
  text: z.string().max(FS_READ_MAX * 2),
  /** 打开文件时的 mtimeMs；磁盘上已变化 → 409。新文件传 null。 */
  baseMtimeMs: z.number().nullable().optional(),
  force: z.boolean().optional(),
});

filesRouter.post("/write", jsonBody(writeBody), handle((c) => {
  const b = c.get("body") as z.infer<typeof writeBody>;
  const root = resolveRoot(b.cwd);
  const { abs, rel } = resolveInside(root, b.path);
  assertWritable(rel);
  const exists = fs.existsSync(abs);
  if (exists && !fs.statSync(abs).isFile()) throw new FsError(400, "目标不是文件");
  if (!b.force) {
    if (!exists && b.baseMtimeMs != null) return json({ ok: false, conflict: true, error: "文件已被删除" }, 409);
    if (exists && b.baseMtimeMs != null) {
      const cur = statOf(abs);
      if (cur.mtimeMs !== b.baseMtimeMs) {
        return json({ ok: false, conflict: true, error: "文件已在磁盘上被修改", mtimeMs: cur.mtimeMs, text: fs.readFileSync(abs, "utf8") }, 409);
      }
    }
    if (exists && b.baseMtimeMs === null) return json({ ok: false, conflict: true, error: "文件已存在" }, 409);
  }
  if (!fs.existsSync(path.dirname(abs))) throw new FsError(400, "父目录不存在");
  const tmp = `${abs}.acp-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, b.text, "utf8");
  fs.renameSync(tmp, abs); // 原子替换
  return json({ ok: true, path: rel, ...statOf(abs) });
}));

const createBody = z.object({ cwd: z.string(), path: z.string(), type: z.enum(["file", "dir"]) });
filesRouter.post("/create", jsonBody(createBody), handle((c) => {
  const b = c.get("body") as z.infer<typeof createBody>;
  const root = resolveRoot(b.cwd);
  const { abs, rel } = resolveInside(root, b.path);
  assertWritable(rel);
  if (fs.existsSync(abs)) throw new FsError(409, "目标已存在");
  if (b.type === "dir") fs.mkdirSync(abs, { recursive: true });
  else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "", { flag: "wx" });
  }
  return json({ ok: true, path: rel, type: b.type });
}));

const renameBody = z.object({ cwd: z.string(), from: z.string(), to: z.string() });
filesRouter.post("/rename", jsonBody(renameBody), handle((c) => {
  const b = c.get("body") as z.infer<typeof renameBody>;
  const root = resolveRoot(b.cwd);
  const from = resolveInside(root, b.from);
  const to = resolveInside(root, b.to);
  assertWritable(from.rel);
  assertWritable(to.rel);
  if (!fs.existsSync(from.abs)) throw new FsError(404, "源文件不存在");
  if (fs.existsSync(to.abs)) throw new FsError(409, "目标已存在");
  fs.mkdirSync(path.dirname(to.abs), { recursive: true });
  fs.renameSync(from.abs, to.abs);
  return json({ ok: true, from: from.rel, to: to.rel });
}));

const deleteBody = z.object({ cwd: z.string(), path: z.string() });
filesRouter.post("/delete", jsonBody(deleteBody), handle(async (c) => {
  const b = c.get("body") as z.infer<typeof deleteBody>;
  const root = resolveRoot(b.cwd);
  const { abs, rel } = resolveInside(root, b.path);
  assertWritable(rel);
  if (!fs.existsSync(abs)) throw new FsError(404, "文件不存在");
  const where = await moveToTrash(abs);
  return json({ ok: true, path: rel, trashed: where });
}));

interface WatchSubscriber {
  send: (obj: unknown) => void;
}

interface SharedWorkspaceWatcher {
  root: string;
  subscribers: Set<WatchSubscriber>;
  watcher: { close(): Promise<void> } | null;
  pending: Array<{ type: string; path: string }>;
  batchTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const sharedWorkspaceWatchers = new Map<string, SharedWorkspaceWatcher>();

export function getActiveWorkspaceWatcherCount(): number {
  return sharedWorkspaceWatchers.size;
}

export async function closeAllWorkspaceWatchers(): Promise<void> {
  const entries = [...sharedWorkspaceWatchers.values()];
  sharedWorkspaceWatchers.clear();
  await Promise.allSettled(
    entries.map(async (entry) => {
      entry.closed = true;
      if (entry.batchTimer) {
        clearTimeout(entry.batchTimer);
        entry.batchTimer = null;
      }
      entry.subscribers.clear();
      await entry.watcher?.close();
    }),
  );
}

function disposeSharedWatcherIfUnused(entry: SharedWorkspaceWatcher): void {
  if (entry.closed || entry.subscribers.size > 0) return;
  entry.closed = true;
  if (sharedWorkspaceWatchers.get(entry.root) === entry) {
    sharedWorkspaceWatchers.delete(entry.root);
  }
  if (entry.batchTimer) {
    clearTimeout(entry.batchTimer);
    entry.batchTimer = null;
  }
  void entry.watcher?.close();
}

// GET /watch?cwd= : SSE，按工作区根目录引用计数共享单一 chokidar watcher，推送 { type: batch, events }（100ms 合并）
filesRouter.get("/watch", handle(async (c) => {
  const root = resolveRoot(c.req.query("cwd") || "");
  const [{ watch }, loadedIgnore] = await Promise.all([
    import("chokidar"),
    loadIgnore(root),
  ]);
  const enc = new TextEncoder();
  // chokidar 的 ignored 是同步回调，所以规则要先读出来（按 mtime 缓存）。
  const ignoreMatcher = loadedIgnore ?? ignore();

  let shared = sharedWorkspaceWatchers.get(root);
  if (!shared || shared.closed) {
    const entry: SharedWorkspaceWatcher = {
      root,
      subscribers: new Set<WatchSubscriber>(),
      watcher: null,
      pending: [],
      batchTimer: null,
      closed: false,
    };
    const broadcast = (obj: unknown) => {
      for (const sub of [...entry.subscribers]) {
        sub.send(obj);
      }
    };
    const watcher = watch(root, {
      ignoreInitial: true,
      ignored: (p: string) => shouldIgnoreWatchPath(root, p, ignoreMatcher),
      awaitWriteFinish: { stabilityThreshold: 120, pollInterval: 60 },
      depth: 12,
    });
    watcher.on("all", (type: string, p: string) => {
      if (entry.closed) return;
      const rel = path.relative(root, p).split(path.sep).join("/");
      if (rel === ".gitignore") ignoreCache.delete(root);
      else if (rel.endsWith("/.gitignore")) nestedIgnoreCache.delete(path.dirname(p));
      entry.pending.push({ type, path: rel });
      if (!entry.batchTimer) {
        entry.batchTimer = setTimeout(() => {
          entry.batchTimer = null;
          if (entry.closed) return;
          const batch = entry.pending;
          entry.pending = [];
          if (batch.length > 0) broadcast({ type: "batch", events: batch });
        }, 100);
      }
    });
    watcher.on("error", (e: unknown) => {
      if (!entry.closed) broadcast({ type: "error", error: String((e as Error)?.message || e) });
    });
    entry.watcher = watcher;
    sharedWorkspaceWatchers.set(root, entry);
    shared = entry;
  }

  let ping: ReturnType<typeof setInterval> | null = null;
  let subscriber: WatchSubscriber | null = null;
  let unsubscribed = false;

  const unsubscribe = () => {
    if (unsubscribed) return;
    unsubscribed = true;
    if (ping) {
      clearInterval(ping);
      ping = null;
    }
    if (subscriber && shared) {
      shared.subscribers.delete(subscriber);
      disposeSharedWatcherIfUnused(shared);
      subscriber = null;
    }
  };

  const stream = new ReadableStream({
    start(controller) {
      const send = (obj: unknown) => {
        if (unsubscribed) return;
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          unsubscribe();
        }
      };
      subscriber = { send };
      shared.subscribers.add(subscriber);
      send({ type: "ready", root });
      ping = setInterval(() => send({ type: "ping" }), 25_000);
      ping.unref?.();
    },
    cancel() {
      unsubscribe();
    },
  });

  if (c.req.raw.signal?.aborted) {
    unsubscribe();
  } else {
    c.req.raw.signal?.addEventListener("abort", unsubscribe, { once: true });
  }

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}));
