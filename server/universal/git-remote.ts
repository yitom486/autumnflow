import { createHash } from "node:crypto";
import { z } from "zod";
import type { GitRemoteState, GitRemoteResult, GitPullRequest } from "../../shared/git-remote";
import { runGit, runGithub } from "./git";

export const remoteName = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
const refName = z
  .string()
  .min(1)
  .max(512)
  .refine((s) => !s.startsWith("-") && !s.includes("\0"));
const target = z.object({ cwd: z.string().min(1), remote: remoteName, version: z.string().length(64) });
export const remoteCommand = z.discriminatedUnion("action", [
  target.extend({ action: z.enum(["fetch", "pull", "push", "listPr"]) }),
  target.extend({ action: z.literal("checkout"), branch: refName }),
  target.extend({
    action: z.literal("createPr"),
    base: refName,
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60000),
    draft: z.boolean(),
  }),
  z.object({
    cwd: z.string().min(1),
    remote: remoteName,
    action: z.literal("add"),
    url: z.string().trim().min(1).max(2048),
  }),
]);

function displayUrl(raw: string) {
  if (!raw) return "";
  if (raw.includes("://")) {
    try {
      const url = new URL(raw);
      return url.protocol + "//" + url.host + url.pathname;
    } catch {
      return "地址已隐藏";
    }
  }
  return raw.split(/[?#]/)[0].replace(/^[^/]*@/, "");
}
function githubRepo(url: string) {
  return (
    url.match(
      /^(?:github\.com:|https:\/\/github\.com\/|ssh:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
    )?.[1] ?? null
  );
}
function lines(text: string) {
  return text.trimEnd().split("\n").filter(Boolean);
}

export async function inspectRemote(repo: string, requested?: string): Promise<GitRemoteState> {
  const git = async (...args: string[]) => {
    const result = await runGit(repo, args);
    if (result.truncated) throw new Error("Git 输出过长，无法核对远程信息");
    return result.ok ? result.out.trimEnd() : "";
  };
  const [names, branchName, headInfo] = await Promise.all([
    git("remote"),
    git("symbolic-ref", "--quiet", "--short", "HEAD"),
    git("log", "-1", "--format=%H%n%s", "HEAD"),
  ]);
  const branch = branchName || null;
  const [sha, subject = ""] = headInfo.split("\n");
  const head = sha || null;
  const remotes = lines(names).filter((s) => remoteName.safeParse(s).success);
  const tracking = branch
    ? await git("for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)", "refs/heads/" + branch)
    : "";
  const [tracked, ref] = tracking.split("\0");
  const upstream = tracked && ref?.startsWith("refs/heads/") ? tracked + "/" + ref.slice(11) : null;
  const remote =
    requested || (remotes.includes(tracked) ? tracked : remotes.includes("origin") ? "origin" : remotes[0] || "");
  if (remote && !remotes.includes(remote)) throw new Error("所选远程已不存在，请刷新");
  const target = upstream && tracked === remote ? ref.slice(11) : branch || "";
  const prefix = "refs/remotes/" + remote + "/";
  const [fetchRaw, pushRaw, mirror, refs, defaultRef] = remote
    ? await Promise.all([
        git("remote", "get-url", remote),
        git("remote", "get-url", "--push", "--all", remote),
        git("config", "--bool", "--get", "remote." + remote + ".mirror"),
        git("for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", prefix),
        git("symbolic-ref", "--quiet", prefix + "HEAD"),
      ])
    : ["", "", "", "", ""];
  const branches = new Map<string, string>();
  for (const row of lines(refs)) {
    const [name, hash, symbolic] = row.split("\0");
    if (!symbolic && name.startsWith(prefix)) branches.set(name.slice(prefix.length), hash);
  }
  const destination = branches.get(target);
  const range = destination && head ? destination + "..." + head : null;
  const [counts, commits] = range
    ? await Promise.all([
        git("rev-list", "--left-right", "--count", range),
        git("log", "--format=%h %s", "-12", destination + ".." + head),
      ])
    : ["", ""];
  const [behind, ahead] = counts ? counts.split(/\s+/).map(Number) : [null, null];
  const urls = lines(pushRaw);
  const pushBlocked =
    mirror === "true"
      ? "镜像远程不支持单分支推送"
      : urls.length !== 1
        ? "推送地址缺失或有多个目标，请在终端核对"
        : null;
  const fetchUrl = displayUrl(fetchRaw),
    pushUrl = displayUrl(urls[0] || "");
  const github = githubRepo(fetchUrl);
  const defaultBranch = defaultRef.startsWith(prefix)
    ? defaultRef.slice(prefix.length)
    : (["main", "master"].find((name) => branches.has(name)) ?? null);
  const version = createHash("sha256")
    .update(JSON.stringify([repo, remote, fetchRaw, pushRaw, mirror, branch, head, upstream, target, destination]))
    .digest("hex");
  return {
    remotes,
    remote,
    branch,
    head,
    subject,
    upstream,
    target,
    fetchUrl,
    pushUrl,
    version,
    github,
    branches: [...branches.keys()],
    defaultBranch,
    behind,
    ahead,
    outgoing: lines(commits),
    pushBlocked,
  };
}

type Command = z.infer<typeof remoteCommand>;
const networkTimeout = 90_000;

function gitFailure(output: string) {
  if (/non-fast-forward|fetch first|rejected/i.test(output)) return "远端拒绝推送，请先抓取并检查分支差异或保护规则。";
  if (/authentication|permission denied|could not read Username|403|401/i.test(output))
    return "Git 认证失败，请在终端检查凭据、SSH 密钥和仓库权限。";
  if (/couldn't find remote ref/i.test(output)) return "远端没有该分支，请检查分支名或先推送。";
  if (/超时/.test(output)) return "操作超时，请刷新核对结果。";
  return "Git 远程操作失败，请检查网络、仓库地址、访问权限和分支策略。";
}

async function ensureClean(repo: string) {
  // Include untracked paths even when status.showUntrackedFiles is disabled.
  const result = await runGit(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "-unormal"]);
  if (!result.ok) throw new Error("无法核对工作区状态，请检查 Git 和目录权限后重试。");
  if (result.out || result.truncated) throw new Error("请先提交或储藏本地修改，并处理未跟踪的文件。");
}

async function checkBranch(repo: string, branch: string) {
  if (!branch || branch.startsWith("-") || !(await runGit(repo, ["check-ref-format", "refs/heads/" + branch])).ok)
    throw new Error("分支名无效");
}

export async function executeRemote(repo: string, cmd: Command): Promise<GitRemoteResult> {
  const { remote, action } = cmd;
  if (action === "add") {
    const ssh = /^git@[\w.-]+:[\w./-]+$/.test(cmd.url);
    if (!ssh && !/^(?:https:\/\/[\w.-]+|ssh:\/\/(?:git@)?[\w.-]+)(?::\d+)?\/[\w./-]+$/.test(cmd.url))
      throw new Error("请输入 HTTPS 或 SSH 地址，不要在地址中填写密码或令牌。");
    const result = await runGit(repo, ["remote", "add", remote, cmd.url]);
    if (!result.ok) throw new Error("无法添加远程，请检查名称是否有效或已存在。");
    return { message: "已添加 " + remote + "，点击抓取以读取远端分支。" };
  }
  const state = await inspectRemote(repo, remote);
  if (state.version !== cmd.version) throw new Error("当前提交、分支或远程已变化，请刷新后重试。");
  const { head, branch, target } = state;
  if (!state.fetchUrl) throw new Error("远程地址无效");
  const network = async (...args: string[]) => {
    const res = await runGit(repo, args, undefined, networkTimeout);
    if (!res.ok) throw new Error(gitFailure(res.out));
  };
  const fetchBranch = async (name: string) => {
    await network(
      "fetch",
      "--no-tags",
      "--no-prune",
      "--no-recurse-submodules",
      "--refmap=",
      "--",
      remote,
      "+refs/heads/" + name + ":refs/remotes/" + remote + "/" + name,
    );
  };
  if (action === "fetch") {
    await fetchBranch("*");
    return { message: "已抓取 " + remote + " 的分支，工作区保持不变。" };
  }
  if (cmd.action === "checkout") {
    await checkBranch(repo, cmd.branch);
    if (!state.branches.includes(cmd.branch)) throw new Error("远程分支不存在，请重新抓取。");
    await ensureClean(repo);
    const result = await runGit(repo, [
      "switch",
      "--no-overwrite-ignore",
      "-c",
      cmd.branch,
      "--track",
      "refs/remotes/" + remote + "/" + cmd.branch,
    ]);
    if (!result.ok) throw new Error("无法创建跟踪分支，请检查是否已有同名本地分支。");
    return { message: "已切换到 " + cmd.branch };
  }
  if (!branch || !head) throw new Error("请先切换到本地分支并创建提交。");
  await checkBranch(repo, target);
  const remoteRef = "refs/remotes/" + remote + "/" + target;
  if (action === "push") {
    if (state.pushBlocked) throw new Error(state.pushBlocked);
    // Pin the source SHA to the confirmation. Never push other refs, tags or submodules.
    await network(
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      "--",
      remote,
      head + ":refs/heads/" + target,
    );
    if (!state.upstream) {
      const track = await runGit(repo, ["branch", "--set-upstream-to=" + remoteRef, branch]);
      if (!track.ok) return { message: "推送已完成，尚未建立上游关联，请先抓取。" };
    }
    return { message: "已推送 " + head.slice(0, 8) + " 到 " + remote + "/" + target };
  }
  if (action === "pull") {
    await ensureClean(repo);
    await fetchBranch(target);
    const latest = await inspectRemote(repo, remote);
    if (
      latest.branch !== branch ||
      latest.head !== head ||
      latest.target !== target ||
      latest.fetchUrl !== state.fetchUrl
    )
      throw new Error("抓取期间分支或远程有变动，已停止合并。");
    if (latest.behind === 0) return { message: "已包含远程分支的全部提交。" };
    if (latest.ahead || latest.behind === null) throw new Error("无法快进，已保留本地提交。请在终端处理分叉。");
    await ensureClean(repo);
    const result = await runGit(repo, [
      "-c",
      "merge.autoStash=false",
      "merge",
      "--ff-only",
      "--no-overwrite-ignore",
      remoteRef,
    ]);
    if (!result.ok) throw new Error("无法快进，请检查本地修改、被忽略的同名文件和分支状态。");
    return { message: "已从 " + remote + "/" + target + " 快进 " + latest.behind + " 个提交。" };
  }
  if (!state.github) throw new Error("请选择 GitHub.com 远程。");
  const api = new GithubPulls(repo, state.github, target);
  if (cmd.action === "listPr") return { message: "已查询当前分支", pulls: await api.list() };
  if (cmd.action !== "createPr") throw new Error("未知操作");
  await checkBranch(repo, cmd.base);
  if (cmd.base === target) throw new Error("目标分支和来源分支不能相同。");
  await api.verify(head);
  const existing = (await api.list()).find((pr) => pr.base === cmd.base);
  if (existing) return { message: "已有相同来源与目标的 PR", pr: existing };
  const pr = await api.create({ head: target, base: cmd.base, title: cmd.title, body: cmd.body, draft: cmd.draft });
  return { message: "已创建 " + (pr.draft ? "草稿 " : "") + "PR #" + pr.number, pr };
}

const prSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  draft: z.boolean().optional(),
  base: z.object({ ref: z.string() }),
});
class GithubPulls {
  constructor(
    private cwd: string,
    private repo: string,
    private head: string,
  ) {}
  private async request(path: string, body?: object) {
    const args = [
      "api",
      "--hostname",
      "github.com",
      "--method",
      body ? "POST" : "GET",
      "repos/" + this.repo + "/" + path,
    ];
    if (body) args.push("--input", "-");
    // Keep large review descriptions and repository metadata out of the response buffer.
    if (path.startsWith("pulls")) {
      const fields = "{number,title,draft,base:{ref:.base.ref}}";
      args.push("--jq", body ? fields : "map(" + fields + ")");
    }
    const result = await runGithub(this.cwd, args, body ? JSON.stringify(body) : undefined);
    if (!result.ok) {
      if (/ENOENT|not found.*gh|gh: No such file/i.test(result.out))
        throw new Error("请先在网关环境安装 GitHub CLI (gh)。");
      if (/401|auth login|GH_TOKEN/i.test(result.out))
        throw new Error("请先在网关终端执行 gh auth login 登录 GitHub。");
      if (/404/.test(result.out)) throw new Error("请确认分支已推送到 GitHub，并检查仓库读取权限。");
      if (/422/.test(result.out)) throw new Error("请核对目标分支、提交差异和已有的 PR。");
      throw new Error("GitHub 请求未确认，请检查网络和权限，重试前先查询已有 PR。");
    }
    if (!result.truncated)
      try {
        return JSON.parse(result.out) as unknown;
      } catch {}
    throw new Error("GitHub 返回数据不完整，请先查询已有 PR。");
  }
  async verify(head: string) {
    const ref = await this.request("git/ref/heads/" + this.head.split("/").map(encodeURIComponent).join("/"));
    const parsed = z.object({ object: z.object({ sha: z.string() }) }).safeParse(ref);
    if (!parsed.success || parsed.data.object.sha !== head)
      throw new Error("GitHub 来源分支与本地提交不同，请先同步。");
  }
  private parse(value: unknown): GitPullRequest {
    const pr = prSchema.safeParse(value);
    if (!pr.success) throw new Error("无法读取 PR 详情，请前往 GitHub 核对。");
    const { number, title, draft, base } = pr.data;
    return {
      number,
      title,
      draft: !!draft,
      base: base.ref,
      url: "https://github.com/" + this.repo + "/pull/" + number,
    };
  }
  async list() {
    const query = new URLSearchParams({ state: "open", head: this.repo.split("/")[0] + ":" + this.head });
    const result = await this.request("pulls?" + query);
    if (!Array.isArray(result)) throw new Error("无法读取 PR 列表");
    return result.map((row) => this.parse(row));
  }
  async create(body: object) {
    return this.parse(await this.request("pulls", body));
  }
}
