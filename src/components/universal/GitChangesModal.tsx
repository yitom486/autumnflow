import React, { useEffect, useState } from "react";
import { GitRemotePanel } from "./GitRemotePanel";
import { useMutation, useQueryClient, useQuery, useIsMutating } from "@tanstack/react-query";
import { X, RefreshCw, FileDiff, Columns2, AlignLeft, Plus, Undo2, MessageSquarePlus, Send, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GitBranchesPanel } from "./GitBranchesPanel";
import { Textarea } from "@/components/ui/textarea";
import { useStudioStore, sessionOf } from "@/stores/useStudioStore";
import { isDirty, useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { openFile } from "@/lib/workbench-actions";
import { Badge } from "@/components/ui/badge";
import { DiffLines, createLinesFromText, parseUnifiedDiff } from "@/components/primitives/FileDiff";
import {
  formatDiffReviewPrompt,
  type DiffReviewComment,
} from "../../../shared/diff-review";
import {
  gitCreateWorktree,
  gitStage,
  gitOperation,
  gitWorkspace,
  type GitAction,
  gitRestore,
  guessLanguage,
  type GitFileChange,
} from "@/lib/universal-api";
import { useGitStatusQuery, useGitFileQuery, invalidateGit } from "@/lib/acp-queries";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface GitChangesModalProps {
  isOpen: boolean;
  onClose: () => void;
  cwd: string | null;
  initialFilePath?: string | null;
}

function statusLabel(s: string): { text: string; variant: "success" | "neutral" | "destructive" | "outline" } {
  if (s === "U") return { text: "冲突", variant: "destructive" };
  if (s === "M") return { text: "修改", variant: "outline" };
  if (s === "A") return { text: "新增", variant: "success" };
  if (s === "D") return { text: "删除", variant: "destructive" };
  if (s === "R") return { text: "改名", variant: "outline" };
  if (s === "?") return { text: "未跟踪", variant: "neutral" };
  return { text: s, variant: "outline" };
}

export const GitChangesModal: React.FC<GitChangesModalProps> = ({
  isOpen,
  onClose,
  cwd: sessionCwd,
  initialFilePath,
}) => {
  const target = useStudioStore((s) => s.gitCwd);
  const cwd = target ?? sessionCwd;
  const external = !!target && target !== sessionCwd;
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<"split" | "unified">("split");
  const [msg, setMsg] = useState<string | null>(null);

  // Server state via TanStack Query (keyed by cwd/file, auto-fetches on open).
  const statusQuery = useGitStatusQuery(cwd, isOpen);
  const files: GitFileChange[] = statusQuery.data?.files || [];
  const branch: string = statusQuery.data?.branch || "";
  const loading = statusQuery.isFetching;

  const [scope, setScope] = useState<"working" | "staged">("working");
  const [panel, setPanel] = useState<"changes" | "branches" | "log" | "stash" | "remote">("changes");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[cwd ?? ""] ?? "";
  const setDraft = (text: string) => setDrafts((prev) => ({ ...prev, [cwd ?? ""]: text }));
  const [name, setName] = useState("");
  const [reviewComments, setReviewComments] = useState<DiffReviewComment[]>([]);
  const [commentTargetKey, setCommentTargetKey] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const workspace = useQuery({
    queryKey: ["universal", "git", "workspace", cwd],
    queryFn: () => gitWorkspace(cwd!),
    enabled: !!cwd && isOpen,
  });
  const data = workspace.data;
  const branchMismatch = !!data?.branch && !!branch && data.branch !== branch;
  const fileQuery = useGitFileQuery(cwd, selected, isOpen && panel === "changes", scope);
  const detail = fileQuery.data;
  const refresh = () => {
    setMsg(null);
    invalidateGit(qc);
  };
  const mutation = useMutation({
    mutationFn: async (task: () => Promise<unknown>) => task(),
    onSuccess: (result) => setMsg(typeof result === "string" && result ? result : "操作成功"),
    onError: (err) => setMsg(errorMessage(err)),
    onSettled: () => invalidateGit(qc),
  });
  const syncing = useIsMutating({ mutationKey: ["git-remote", cwd] }) > 0;
  const busy = syncing || mutation.isPending || statusQuery.isFetching || workspace.isFetching;
  const run = (task: () => Promise<unknown>, question?: string) => {
    if (!busy && cwd && (!question || confirm(question))) mutation.mutate(task);
  };
  const discard = (task: () => Promise<unknown>, question: string) => {
    if (useWorkbenchStore.getState().tabs.some(isDirty)) {
      setMsg("请先保存编辑器中的修改。");
      return;
    }
    run(task, question);
  };
  const action = (action: GitAction, value: string, question?: string) => {
    if (
      ["switch", "branch", "merge", "apply", "stash"].includes(action) &&
      useWorkbenchStore.getState().tabs.some(isDirty)
    ) {
      setMsg("请先保存编辑器中的修改。");
      return;
    }
    run(async () => {
      const result = await gitOperation(cwd!, "action", { action, value, index: data?.index ?? undefined });
      if (action === "commit") setDraft("");
      if (action === "branch" || action === "worktree") setName("");
      return result;
    }, question);
  };
  const askAgent = (text: string) => {
    const state = useStudioStore.getState();
    state.setDraft([sessionOf(state).draft, text].filter(Boolean).join("\n"));
    onClose();
  };
  const addReviewComment = (file: string, hunkLabel: string | null, snippet: string | null) => {
    const trimmed = commentDraft.trim();
    if (!trimmed) return;
    setReviewComments((prev) => [
      ...prev,
      {
        id: `rev-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        file,
        scope,
        hunkLabel,
        snippet,
        comment: trimmed,
        createdAt: Date.now(),
      },
    ]);
    setCommentDraft("");
    setCommentTargetKey(null);
  };
  const sendReviewCommentsToAgent = () => {
    const prompt = formatDiffReviewPrompt(reviewComments);
    if (!prompt) return;
    setReviewComments([]);
    setCommentTargetKey(null);
    setCommentDraft("");
    askAgent(prompt);
  };
  const createWorktreeAndOpen = (branchName: string) => {
    if (!cwd || busy) return;
    if (useWorkbenchStore.getState().tabs.some(isDirty)) {
      setMsg("请先保存编辑器中的修改。");
      return;
    }
    const cleanBranch =
      branchName.trim() || `wt/task-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
    run(async () => {
      const created = await gitCreateWorktree(cwd, cleanBranch, false);
      setName("");
      useStudioStore.getState().setWorkspace(created.worktreePath);
      onClose();
      return created.message ?? `已在独立工作树 ${cleanBranch} 开启会话`;
    });
  };
  const changed = (file: GitFileChange, kind: typeof scope) => (kind === "staged" ? file.staged : !!file.worktree);
  const select = (file: GitFileChange, kind: typeof scope) => {
    setScope(kind);
    setSelected(file.path);
  };
  // Close on Escape key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen) {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (isOpen) {
      setSelected(null);
      setPanel("changes");
      setMsg(null);
    }
  }, [isOpen, cwd, initialFilePath]);
  useEffect(() => {
    if (!isOpen || !statusQuery.data) return;
    if (files.some((f) => f.path === selected && changed(f, scope))) return;
    const first = files.find((f) => f.path === (selected || initialFilePath)) ?? files[0];
    if (first) select(first, first.worktree ? "working" : "staged");
    else setSelected(null);
  }, [selected, scope, isOpen, initialFilePath, statusQuery.data]);
  useEffect(() => {
    setName("");
  }, [cwd]);
  if (!isOpen) return null;
  const queryError =
    (statusQuery.error as Error | null)?.message ?? fileQuery.error?.message ?? workspace.error?.message ?? null;
  const parsedDiff = parseUnifiedDiff(detail?.unified || "");
  const modeChange = detail?.unified?.match(/^old mode (\d+)\nnew mode (\d+)$/m);
  const allLines =
    detail?.unified && parsedDiff.lines.length > 0
      ? parsedDiff.lines
      : detail
        ? createLinesFromText(detail.before ?? "", detail.after ?? "")
        : [];
  const lines = allLines.slice(0, 2000);
  const truncated = allLines.length > lines.length;
  const groups: Array<typeof lines> = [];
  for (const line of lines) {
    if (!groups.length || line.type === "hunk") groups.push([]);
    groups[groups.length - 1].push(line);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80" onClick={onClose}>
      <div
        className="w-full max-w-6xl h-[86dvh] rounded-2xl border border-border bg-card p-4 text-foreground text-xs flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 overflow-x-auto border-b border-border pb-2 shrink-0 [&>*]:shrink-0">
          <FileDiff className="w-4 h-4 text-primary" />
          <h2 className="font-bold text-sm">代码变更</h2>
          {branch && (
            <Badge variant="outline" className="font-mono text-[10px]">
              {branch}
            </Badge>
          )}
          <Badge variant="outline" className="font-mono text-[10px]">
            {files.length} 个文件
          </Badge>
          <div className="flex-1" />
          <div className="flex rounded-lg border border-border overflow-hidden">
            <button
              onClick={() => setView("split")}
              title="前后对照"
              className={`p-1.5 ${view === "split" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              <Columns2 className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setView("unified")}
              title="统一 diff"
              className={`p-1.5 ${view === "unified" ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              <AlignLeft className="w-3.5 h-3.5" />
            </button>
          </div>
          <button
            onClick={refresh}
            title="刷新"
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          </button>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {external && (
          <div role="status" className="flex shrink-0 items-center gap-2 border-b border-border py-2">
            <Badge variant="warning">终端工作树</Badge>
            <span className="min-w-0 flex-1 truncate font-mono" title={target}>
              {target}
            </span>
            {sessionCwd && (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => useStudioStore.getState().setGitChangesOpen(true)}
              >
                返回会话项目
              </Button>
            )}
          </div>
        )}
        <nav className="flex items-center gap-1 overflow-x-auto py-2">
          {(
            [
              ["changes", "变更"],
              ["branches", "分支与工作树"],
              ["remote", "远程与 PR"],
              ["log", "历史"],
              ["stash", "储藏"],
            ] as const
          ).map(([key, label]) => (
            <Button
              key={key}
              size="sm"
              variant={panel === key ? "secondary" : "ghost"}
              onClick={() => {
                setMsg(null);
                setPanel(key);
              }}
            >
              {label}
            </Button>
          ))}
          {panel !== "remote" && data?.github && branch && branch !== "HEAD" && (
            <a
              className="ml-auto whitespace-nowrap text-primary hover:underline"
              href={"https://github.com/" + data.github + "/compare/" + encodeURIComponent(branch) + "?expand=1"}
              target="_blank"
              rel="noreferrer"
              title="使用已推送的远端分支在 GitHub 审查并创建 PR"
            >
              GitHub PR ↗
            </a>
          )}
        </nav>
        {(msg || queryError) && (
          <div
            role="status"
            className="mt-2 max-h-28 shrink-0 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background p-2 text-muted-foreground"
          >
            {msg || queryError}
          </div>
        )}
        {!cwd && <div className="p-4 text-muted-foreground">无会话工作目录：先打开或新建一个会话。</div>}

        {cwd && (
          <GitRemotePanel
            key={cwd}
            cwd={cwd}
            active={panel === "remote"}
            busy={busy}
            status={statusQuery.isError ? undefined : statusQuery.data}
            onReview={() => setPanel("changes")}
            localBranches={data?.branches ?? []}
          />
        )}
        {panel === "branches" && (
          <GitBranchesPanel
            data={data}
            branch={branch}
            name={name}
            setName={setName}
            busy={busy}
            external={external}
            action={action}
            onCreateWorktreeAndOpen={createWorktreeAndOpen}
            warn={setMsg}
            onClose={onClose}
            manage={(tree, operation, question) =>
              run(() => gitOperation(cwd!, "worktree", { operation, snapshot: tree.snapshot }), question)
            }
          />
        )}
        {panel === "log" && (
          <pre className="overflow-auto rounded-lg bg-muted/50 p-3 leading-6">{data?.log || "暂无提交记录"}</pre>
        )}
        {panel === "stash" && (
          <div className="space-y-3 overflow-auto">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                action(
                  "stash",
                  "AutumnFlow " + branch,
                  "储藏已跟踪文件的修改并清理对应工作区及暂存区？未跟踪文件将保留。",
                )
              }
            >
              储藏已跟踪的修改
            </Button>
            {data?.stashes.map((s) => (
              <div key={s.id} className="flex items-center justify-between border-b border-border py-2">
                {s.label}
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => action("apply", s.id, "应用该记录并保留储藏副本？")}
                >
                  应用
                </Button>
              </div>
            ))}
          </div>
        )}
        {panel === "changes" && (
          <div className="flex flex-1 min-h-0 flex-col gap-3 md:flex-row">
            <div className="flex min-h-0 max-h-[42%] flex-col gap-2 md:max-h-none md:w-72 md:shrink-0">
              <div className="flex-1 space-y-1 overflow-y-auto">
                {statusQuery.data?.truncated && (
                  <p className="text-warning">变更列表已截断，提交前请核对完整暂存区。</p>
                )}
                {(["working", "staged"] as const).map((kind) => {
                  const group = files.filter((f) => changed(f, kind));
                  return (
                    <section key={kind}>
                      <h3 className="sticky top-0 z-10 bg-card py-2 font-medium text-muted-foreground">
                        {kind === "working" ? "工作区" : "已暂存"} · {group.length}
                      </h3>
                      {group.map((f) => {
                        const lab = statusLabel(kind === "working" ? f.worktree : f.index);
                        const path = f.path;
                        const reviewed = scope === "working" && selected === path && detail?.file === path;
                        const snapshot =
                          reviewed && !truncated && !fileQuery.isFetching && !queryError && !branchMismatch
                            ? detail.restoreSnapshot
                            : null;
                        return (
                          <div
                            key={path}
                            className={
                              "flex items-center gap-1 rounded-lg px-1 py-0.5 " +
                              (path === selected && scope === kind ? "bg-muted" : "hover:bg-muted/60")
                            }
                          >
                            <Badge variant={lab.variant} className="text-[10px]">
                              {lab.text}
                            </Badge>
                            <Button
                              title={path}
                              variant="ghost"
                              size="xs"
                              className="min-w-0 flex-1 shrink justify-start font-mono"
                              onClick={() => select(f, kind)}
                            >
                              <span className="truncate">
                                {kind === "staged" && f.original ? f.original + " → " : ""}
                                {path}
                              </span>
                            </Button>
                            {kind === "staged" ? (
                              <Button
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => run(() => gitOperation(cwd!, "unstage", { file: path }))}
                              >
                                取消暂存
                              </Button>
                            ) : (
                              <>
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  title="暂存文件"
                                  aria-label={"暂存 " + path}
                                  disabled={busy}
                                  onClick={() =>
                                    run(
                                      () => gitStage(cwd!, path),
                                      f.conflict ? "已手动解决冲突并准备暂存？" : undefined,
                                    )
                                  }
                                >
                                  <Plus />
                                </Button>
                                {!f.conflict && f.worktree !== "?" && (
                                  <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label={"放弃未暂存修改 " + path}
                                    title={
                                      !reviewed
                                        ? "请先选择文件查看工作区差异"
                                        : snapshot
                                          ? "放弃该文件未暂存修改"
                                          : "无法核对完整差异，请刷新或在终端检查"
                                    }
                                    disabled={busy || !snapshot}
                                    onClick={() =>
                                      snapshot &&
                                      discard(
                                        () => gitRestore(cwd!, path, snapshot),
                                        "将 " + path + " 恢复为暂存区版本？此文件全部未暂存修改会丢失。",
                                      )
                                    }
                                  >
                                    <Undo2 />
                                  </Button>
                                )}
                              </>
                            )}
                          </div>
                        );
                      })}
                    </section>
                  );
                })}
                {!files.length && !loading && !queryError && (
                  <p className="text-muted-foreground">工作区干净，无变更。</p>
                )}
              </div>
              {branchMismatch && !busy && <p className="text-warning">当前分支已变化，请刷新并重新审查。</p>}
              <Textarea
                placeholder="提交说明"
                aria-label="提交说明"
                className="max-h-24 min-h-12 text-xs"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
              />
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!data?.index || external}
                  title={external ? "请在这个工作树新建会话后起草" : undefined}
                  onClick={() =>
                    askAgent("请只读检查当前仓库的 git diff --cached，生成一条简洁的提交说明，不要执行提交。")
                  }
                >
                  请 AI 起草
                </Button>
                <Button
                  size="sm"
                  className="flex-1"
                  disabled={
                    busy ||
                    !!queryError ||
                    branchMismatch ||
                    !files.some((f) => f.staged) ||
                    !data?.index ||
                    !draft.trim() ||
                    statusQuery.data?.truncated ||
                    files.some((f) => f.conflict)
                  }
                  onClick={() => action("commit", draft, `将全部已暂存内容提交到 ${branch}？`)}
                >
                  提交暂存区
                </Button>
              </div>
            </div>
            <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded-xl border border-border bg-background/60 p-2">
              {reviewComments.length > 0 && (
                <div
                  data-testid="diff-review-bar"
                  className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/35 bg-primary/10 px-2.5 py-1.5 text-xs"
                >
                  <span className="font-medium text-foreground">
                    已收集{" "}
                    <span className="font-mono font-semibold tabular-nums">
                      {reviewComments.length}
                    </span>{" "}
                    条代码审查批注（涉及{" "}
                    <span className="font-mono tabular-nums">
                      {new Set(reviewComments.map((c) => c.file)).size}
                    </span>{" "}
                    个文件）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setReviewComments([])}
                    >
                      清空
                    </Button>
                    <Button
                      size="xs"
                      disabled={external}
                      title={external ? "请在该工作树中开启会话后再发送批注" : undefined}
                      onClick={sendReviewCommentsToAgent}
                      className="gap-1"
                    >
                      <Send className="size-3" />
                      发给智能体修改
                    </Button>
                  </div>
                </div>
              )}
              {selected && (
                <div className="mb-2 flex flex-wrap items-center gap-2 text-muted-foreground">
                  <span className="truncate font-mono">
                    {scope === "working" ? "暂存区 → 工作区" : "HEAD → 暂存区"} · {selected}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      const targetKey = `${selected}::file`;
                      setCommentTargetKey((prev) => (prev === targetKey ? null : targetKey));
                      setCommentDraft("");
                    }}
                    className="gap-1"
                  >
                    <MessageSquarePlus className="size-3" />
                    批注此文件
                  </Button>
                  {!external && files.find((f) => f.path === selected)?.conflict && (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void openFile(cwd!, selected, { pin: true });
                        onClose();
                      }}
                    >
                      在编辑器中解决冲突
                    </Button>
                  )}
                </div>
              )}
              {selected && commentTargetKey === `${selected}::file` && (
                <div className="mb-2 space-y-1.5 rounded-lg border border-border bg-card p-2">
                  <Textarea
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    placeholder={`对 ${selected} 写一条修改批注…`}
                    className="min-h-14 text-xs"
                  />
                  <div className="flex justify-end gap-1.5">
                    <Button size="xs" variant="ghost" onClick={() => setCommentTargetKey(null)}>
                      取消
                    </Button>
                    <Button
                      size="xs"
                      disabled={!commentDraft.trim()}
                      onClick={() => addReviewComment(selected, null, null)}
                    >
                      添加批注
                    </Button>
                  </div>
                </div>
              )}
              {selected &&
                reviewComments
                  .filter((c) => c.file === selected && c.hunkLabel === null)
                  .map((c) => (
                    <div
                      key={c.id}
                      className="mb-2 flex items-start justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs"
                    >
                      <span className="text-foreground">{c.comment}</span>
                      <button
                        type="button"
                        aria-label="删除批注"
                        onClick={() =>
                          setReviewComments((prev) => prev.filter((item) => item.id !== c.id))
                        }
                        className="text-muted-foreground hover:text-destructive cursor-pointer"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
              {modeChange && (
                <p className="mb-2 font-mono">
                  文件模式 {modeChange[1]} → {modeChange[2]}
                </p>
              )}
              {detail?.truncated && <p className="text-warning">差异已截断，无法分块操作或放弃整份修改。</p>}
              {!selected ? (
                <div className="text-muted-foreground p-3">左侧选择文件查看变更。</div>
              ) : !detail ? (
                <div className="text-muted-foreground p-3">加载中…</div>
              ) : detail.binary ? (
                <div className="text-muted-foreground p-3">二进制文件，跳过内容展示。</div>
              ) : lines.length === 0 ? (
                <div className="text-muted-foreground p-3">暂无文本差异。</div>
              ) : (
                <div>
                  {truncated && (
                    <div className="mb-2 rounded-lg border border-border bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">
                      仅显示前 2000 行（共 {allLines.length} 行），无法分块操作或放弃整份修改。
                    </div>
                  )}
                  {groups.map((group, i) => {
                    const h =
                      !truncated && group[0]?.type === "hunk" && detail.hunks?.[i]?.label === group[0]?.content
                        ? detail.hunks[i]
                        : undefined;
                    const hunkKey = h ? `${detail.file}::${h.label}` : null;
                    const hunkComments = h
                      ? reviewComments.filter((c) => c.file === detail.file && c.hunkLabel === h.label)
                      : [];
                    const hunkSnippet = h
                      ? group
                          .slice(1, 13)
                          .map((l) => `${l.type === "added" ? "+" : l.type === "removed" ? "-" : " "}${l.content}`)
                          .join("\n")
                      : null;
                    return (
                      <section key={h?.id ?? i} className="mb-2">
                        {h && (
                          <div className="mb-1 flex items-center gap-1 rounded bg-muted/50 px-2">
                            <span className="mr-auto truncate font-mono">{h.label}</span>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => {
                                setCommentTargetKey((prev) => (prev === hunkKey ? null : hunkKey));
                                setCommentDraft("");
                              }}
                              className="gap-1"
                            >
                              <MessageSquarePlus className="size-3" />
                              批注此块
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              onClick={() =>
                                run(() =>
                                  gitOperation(cwd!, "hunk", {
                                    action: scope === "working" ? "stage" : "unstage",
                                    file: detail.file,
                                    id: h.id,
                                  }),
                                )
                              }
                            >
                              {scope === "working" ? "暂存此块" : "取消暂存此块"}
                            </Button>
                            {scope === "working" && (
                              <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                onClick={() =>
                                  discard(
                                    () =>
                                      gitOperation(cwd!, "hunk", { action: "restore", file: detail.file, id: h.id }),
                                    "放弃此块的未暂存修改？",
                                  )
                                }
                              >
                                放弃此块
                              </Button>
                            )}
                          </div>
                        )}
                        {h && hunkKey && commentTargetKey === hunkKey && (
                          <div className="mb-1.5 space-y-1.5 rounded-lg border border-border bg-card p-2">
                            <Textarea
                              value={commentDraft}
                              onChange={(e) => setCommentDraft(e.target.value)}
                              placeholder={`针对 ${h.label} 填写修改意见…`}
                              className="min-h-14 text-xs"
                            />
                            <div className="flex justify-end gap-1.5">
                              <Button size="xs" variant="ghost" onClick={() => setCommentTargetKey(null)}>
                                取消
                              </Button>
                              <Button
                                size="xs"
                                disabled={!commentDraft.trim()}
                                onClick={() => addReviewComment(detail.file, h.label, hunkSnippet)}
                              >
                                添加批注
                              </Button>
                            </div>
                          </div>
                        )}
                        {hunkComments.map((c) => (
                          <div
                            key={c.id}
                            className="mb-1 flex items-start justify-between gap-2 rounded-lg border border-primary/30 bg-card px-2.5 py-1.5 text-xs"
                          >
                            <span className="text-foreground">{c.comment}</span>
                            <button
                              type="button"
                              aria-label="删除批注"
                              onClick={() =>
                                setReviewComments((prev) => prev.filter((item) => item.id !== c.id))
                              }
                              className="text-muted-foreground hover:text-destructive cursor-pointer"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        ))}
                        <DiffLines
                          lines={h ? group.slice(1) : group}
                          language={guessLanguage(detail.file)}
                          variant={view}
                        />
                      </section>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
