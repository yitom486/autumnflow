import { useId, useState } from "react";
import { useQueryClient, useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CloudDownload,
  GitBranch,
  GitPullRequest as PullIcon,
  LoaderCircle,
  Plus,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { gitRemote, gitRemoteOperation } from "@/lib/git-remote";
import { invalidateGit } from "@/lib/acp-queries";
import { useWorkbenchStore, isDirty } from "@/stores/useWorkbenchStore";
import type { GitStatusResult } from "@/lib/universal-api";
import type { GitRemoteOperation, GitRemoteState } from "../../../shared/git-remote";

interface Props {
  cwd: string;
  active: boolean;
  busy: boolean;
  status?: GitStatusResult;
  onReview: () => void;
  localBranches: string[];
}

export function GitRemotePanel({ cwd, active, busy, status, onReview, localBranches }: Props) {
  const reasonId = useId();
  const unsaved = useWorkbenchStore((s) => s.tabs.some(isDirty));
  const qc = useQueryClient();
  const [remote, select] = useState("");
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("origin");
  const [url, setUrl] = useState("");
  const [filter, setFilter] = useState("");
  const [warning, warn] = useState("");
  const query = useQuery({
    queryKey: ["universal", "git", "remote", cwd, remote],
    queryFn: () => gitRemote(cwd, remote),
    enabled: active,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const state = query.data;
  const mutation = useMutation({
    mutationKey: ["git-remote", cwd],
    mutationFn: ({ snapshot, op }: { snapshot: GitRemoteState; op: GitRemoteOperation }) =>
      gitRemoteOperation(cwd, snapshot, op),
    retry: false,
    onSuccess: (_, { op }) => {
      if (op.action === "add") {
        select(op.name);
        setAdding(false);
        setUrl("");
        setName("");
      }
    },
    onSettled: () => invalidateGit(qc),
  });
  if (!active && (!query.data || query.error)) return null;
  const working = busy || query.isFetching || mutation.isPending;
  function choose(value: string) {
    select(value);
    setAdding(false);
    setFilter("");
    warn("");
    mutation.reset();
  }
  function run(op: GitRemoteOperation, question?: string) {
    if (working || !state) return;
    if ((op.action === "checkout" || op.action === "pull") && useWorkbenchStore.getState().tabs.some(isDirty)) {
      warn("请先保存编辑器中的修改。");
      return;
    }
    if (question && !confirm(question)) return;
    warn("");
    mutation.mutate({ snapshot: state, op });
  }
  if (query.error)
    return (
      <div role="alert" className="flex items-center gap-2 text-destructive">
        {query.error.message}
        <Button size="sm" variant="outline" onClick={() => (remote ? choose("") : void query.refetch())}>
          重新读取
        </Button>
      </div>
    );
  if (!state)
    return (
      <p role="status" className="py-4 text-muted-foreground">
        正在读取本地跟踪信息…
      </p>
    );
  const { head, branch, upstream, target, github, ahead, behind, pushBlocked } = state;
  const ready = !!head && !!branch;
  const files = status?.files ?? [];
  const untracked = files.filter((file) => file.worktree === "?").length;
  const changes = [
    untracked && `${untracked} 个未跟踪文件`,
    files.length > untracked && `${files.length - untracked} 个本地变更`,
  ].filter(Boolean).join("、");
  const worktreeIssue = !status ? "无法核对工作区状态，请刷新重试"
    : status.truncated ? "变更列表过长，请先核对本地改动"
    : changes ? `请先处理 ${changes}`
    : unsaved ? "请先保存编辑器中的修改" : "";
  const pullIssue = working ? "正在处理 Git 操作，请稍候"
    : !branch ? "请先切换到本地分支"
    : !head ? "请先创建初始提交"
    : worktreeIssue;
  const dest = state.remote + "/" + target;
  const pulls = mutation.data?.pulls ?? (mutation.data?.pr ? [mutation.data.pr] : []);
  const showAdd = adding || !state.remotes.length;
  const filtered = state.branches.filter((b) => b.toLowerCase().includes(filter.toLowerCase()));
  return (
    <div hidden={!active} aria-label="远程同步" className="@container min-h-0 flex-1 overflow-y-auto py-1">
      <div className="flex flex-wrap items-center gap-1 border-b border-border pb-2">
        {state.remotes.map((r) => (
          <Button
            key={r}
            variant={state.remote === r ? "secondary" : "ghost"}
            size="sm"
            aria-pressed={state.remote === r}
            disabled={mutation.isPending}
            onClick={() => choose(r)}
          >
            {r}
          </Button>
        ))}
        {!!state.remotes.length && (
          <Button
            className="ml-auto"
            size="xs"
            variant="ghost"
            disabled={working}
            onClick={() => {
              setName("");
              setAdding(!adding);
            }}
          >
            <Plus />
            添加远程
          </Button>
        )}
      </div>
      {showAdd && (
        <div className="space-y-2 border-b border-border py-3">
          <h3 className="font-medium">连接远程仓库</h3>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="w-32"
              aria-label="远程名称"
              value={name}
              placeholder="origin"
              onChange={(e) => setName(e.target.value)}
            />
            <Input
              className="min-w-48 flex-1"
              aria-label="仓库地址"
              value={url}
              placeholder="https://github.com/owner/repo.git"
              onChange={(e) => setUrl(e.target.value)}
            />
            <Button
              size="sm"
              disabled={working || !url.trim() || !name.trim()}
              onClick={() => run({ action: "add", name: name.trim(), url: url.trim() })}
            >
              添加
            </Button>
          </div>
          <p className="text-muted-foreground">使用 HTTPS 或 SSH 地址，凭据由网关上的 Git 管理。请勿粘贴令牌。</p>
        </div>
      )}
      <div
        role="status"
        aria-live="polite"
        className="sticky top-0 z-10 flex min-h-9 max-h-28 flex-wrap items-center gap-2 overflow-y-auto bg-card py-1 text-muted-foreground"
      >
        {mutation.isPending ? (
          <>
            <LoaderCircle className="size-3.5 animate-spin" />
            正在处理，请稍候…
          </>
        ) : warning || mutation.error ? (
          <span className="text-destructive">{warning || mutation.error?.message}</span>
        ) : (
          (mutation.data?.message ?? (state.remote ? "以下比较基于本地记录，点击抓取更新远端信息。" : "尚未配置远程。"))
        )}
        {pulls.map((pr) => (
          <a key={pr.number} className="text-primary hover:underline" href={pr.url} target="_blank" rel="noreferrer">
            #{pr.number} {pr.title} {pr.draft ? "· 草稿" : ""} → {pr.base} ↗
          </a>
        ))}
        {mutation.data?.pulls?.length === 0 && "暂无开放的 PR"}
      </div>
      {!!state.remote && (
        <div className="grid min-w-0 gap-5 @[740px]:grid-cols-2">
          <div className="min-w-0 space-y-3">
            <div className="space-y-1">
              <h3 className="flex items-center gap-1.5 break-all text-sm font-medium">
                <GitBranch className="size-4 shrink-0" />
                {branch || "分离的 HEAD"} {head?.slice(0, 8)}
              </h3>
              <p className="break-all font-mono text-muted-foreground">{state.fetchUrl}</p>
              {state.pushUrl !== state.fetchUrl && (
                <p className="break-all font-mono text-warning">推送至 {state.pushUrl}</p>
              )}
              {ready ? (
                <p className="break-all">
                  {upstream === dest ? "跟踪" : "同步目标"} {dest} ·{" "}
                  {ahead === null ? "尚无跟踪记录" : "领先 " + ahead + " · 落后 " + behind}
                </p>
              ) : (
                <p className="text-muted-foreground">切换到本地分支并创建提交后可推送。</p>
              )}
              {upstream && upstream !== dest && (
                <p className="break-all text-warning">当前上游为 {upstream}，推送后保持原关联。</p>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" disabled={working} onClick={() => run({ action: "fetch" })}>
                <CloudDownload />
                抓取
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!!pullIssue}
                aria-describedby={pullIssue ? reasonId : undefined}
                onClick={() => run({ action: "pull" }, "抓取 " + dest + " 并快进本地 " + branch + "？分叉时会停止。")}
              >
                <ArrowDown />
                拉取
              </Button>
              <Button
                size="sm"
                disabled={working || !ready || !!pushBlocked}
                onClick={() =>
                  run(
                    { action: "push" },
                    "将本地 " +
                      branch +
                      " 的 " +
                      head?.slice(0, 12) +
                      " 及其历史推送到 " +
                      state.pushUrl +
                      " 的 " +
                      target +
                      " 分支？" +
                      (!upstream ? " 将设置上游跟踪。" : ""),
                  )
                }
              >
                <ArrowUp />
                推送
              </Button>
            </div>
            {pullIssue && (
              <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
                <span id={reasonId} role="status">暂时无法拉取，{pullIssue}。</span>
                {!working && !!files.length && (
                  <Button size="xs" variant="outline" onClick={onReview}>查看变更</Button>
                )}
              </div>
            )}
            {pushBlocked && <p className="text-warning">{pushBlocked}</p>}
            {!!behind && !!ahead && <p className="text-warning">分支已分叉，请在终端合并或变基后再同步。</p>}
            {!!state.outgoing.length && (
              <div className="space-y-1">
                <h4 className="font-medium">待推送提交{ahead && ahead > 12 ? "（最近 12 条）" : ""}</h4>
                {state.outgoing.map((line) => (
                  <p key={line} className="truncate font-mono text-muted-foreground" title={line}>
                    {line}
                  </p>
                ))}
              </div>
            )}
            <div className="border-t border-border pt-3">
              <h4 className="mb-2 font-medium">远程跟踪分支 · {state.branches.length}</h4>
              {state.branches.length > 8 && (
                <Input
                  aria-label="搜索远程分支"
                  placeholder="搜索分支"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                />
              )}
              <div className="max-h-52 overflow-y-auto">
                {filtered.slice(0, 100).map((b) => (
                  <div key={b} className="flex min-h-8 items-center justify-between gap-1">
                    <span className="truncate font-mono" title={b}>
                      {b}
                    </span>
                    {localBranches.includes(b) ? (
                      <span className="shrink-0 text-muted-foreground">本地已有</span>
                    ) : (
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={working || !!worktreeIssue}
                        onClick={() =>
                          run(
                            { action: "checkout", branch: b },
                            "新建本地分支 " + b + " 并跟踪 " + state.remote + "/" + b + "？",
                          )
                        }
                      >
                        检出
                      </Button>
                    )}
                  </div>
                ))}
                {filtered.length > 100 && <p>仅列出前 100 条，请搜索具体分支。</p>}
              </div>
            </div>
          </div>
          {github && ready ? (
            <PullRequestForm key={[cwd, github, branch, target].join(":")} state={state} busy={working} run={run} />
          ) : (
            <p className="border-t border-border pt-3 text-muted-foreground">
              选择 GitHub.com 远程和已提交的本地分支后，可直接创建 PR。
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function PullRequestForm({
  state,
  busy,
  run,
}: {
  state: GitRemoteState;
  busy: boolean;
  run: (op: GitRemoteOperation, question?: string) => void;
}) {
  const { github, target, subject, defaultBranch } = state;
  const [chosenBase, setBase] = useState<string | null>(null);
  const base = chosenBase ?? (defaultBranch === target ? "" : (defaultBranch ?? ""));
  const [chosenTitle, setTitle] = useState<string | null>(null);
  const title = chosenTitle ?? subject.slice(0, 256);
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(true);
  const to = base.trim();
  const canCreate = !!to && to !== target && !!title.trim();
  return (
    <section className="min-w-0 space-y-3 border-t border-border pt-3 @[740px]:border-t-0 @[740px]:border-l @[740px]:pt-0 @[740px]:pl-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="mr-auto flex items-center gap-1.5 text-sm font-medium">
          <PullIcon className="size-4" />
          GitHub PR
        </h3>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => run({ action: "listPr" })}>
          查询已有 PR
        </Button>
      </div>
      <p className="break-all font-mono">
        {github} · {target} → {to || "选择目标"}
      </p>
      <label className="block space-y-1">
        <span>目标分支</span>
        <Input value={base} placeholder="输入目标分支名" onChange={(e) => setBase(e.target.value)} />
      </label>
      <div className="flex flex-wrap gap-1">
        {state.branches
          .filter((b) => b !== target)
          .slice(0, 4)
          .map((b) => (
            <Button
              key={b}
              size="xs"
              className="max-w-40"
              variant={b === to ? "secondary" : "ghost"}
              onClick={() => setBase(b)}
            >
              <span className="truncate">{b}</span>
            </Button>
          ))}
      </div>
      <label className="block space-y-1">
        <span>PR 标题</span>
        <Input value={title} maxLength={256} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="block space-y-1">
        <span>PR 说明</span>
        <Textarea
          className="min-h-32 max-h-64"
          maxLength={60000}
          value={body}
          placeholder="本次改动和验证方式，支持 Markdown"
          onChange={(e) => setBody(e.target.value)}
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" aria-pressed={draft} variant={draft ? "secondary" : "ghost"} onClick={() => setDraft(true)}>
          草稿
        </Button>
        <Button
          size="sm"
          aria-pressed={!draft}
          variant={!draft ? "secondary" : "ghost"}
          onClick={() => setDraft(false)}
        >
          可评审
        </Button>
        <Button
          className="ml-auto"
          size="sm"
          disabled={busy || !canCreate}
          onClick={() =>
            run(
              { action: "createPr", base: to, title: title.trim(), body, draft },
              "在 " +
                github +
                " 创建" +
                (draft ? "草稿" : "可评审") +
                " PR？\n" +
                target +
                " → " +
                to +
                "\n" +
                title.trim() +
                "\n标题和说明将发送到 GitHub。",
            )
          }
        >
          创建 PR
        </Button>
      </div>
      {to === target && <p className="text-warning">请选择与来源不同的目标分支。</p>}
      <p className="text-muted-foreground">
        请先推送来源分支。在网关终端用 gh auth login 登录 GitHub，创建时会核对远端提交。
      </p>
      <a
        className="inline-block text-primary hover:underline"
        href={
          "https://github.com/" +
          github +
          "/compare/" +
          (to ? encodeURIComponent(to) + "..." : "") +
          encodeURIComponent(target) +
          "?expand=1"
        }
        target="_blank"
        rel="noreferrer"
      >
        在 GitHub 比较 ↗
      </a>
    </section>
  );
}
