import { GitBranch, GitFork, LockKeyhole, LockKeyholeOpen, Terminal, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import type { GitAction, GitWorkspace } from "@/lib/universal-api";
import { sessionOf, useStudioStore } from "@/stores/useStudioStore";
import { isDirty, useWorkbenchStore } from "@/stores/useWorkbenchStore";

type Tree = GitWorkspace["worktrees"][number];

interface Props {
  data?: GitWorkspace;
  branch: string;
  busy: boolean;
  external: boolean;
  name: string;
  setName: (name: string) => void;
  action: (action: GitAction, value: string, question: string) => void;
  onCreateWorktreeAndOpen?: (branchName: string) => void;
  manage: (tree: Tree, operation: "lock" | "unlock" | "remove", question: string) => void;
  warn: (message: string) => void;
  onClose: () => void;
}

export function GitBranchesPanel({
  data,
  branch,
  busy,
  external,
  name,
  setName,
  action,
  onCreateWorktreeAndOpen,
  manage,
  warn,
  onClose,
}: Props) {
  const trees = data?.worktrees ?? [];
  const checkedOut = new Map(trees.filter((tree) => !tree.detached).map((tree) => [tree.branch, tree]));
  const existing = data?.branches.includes(name.trim());
  const openSession = (dir: string) => {
    if (useWorkbenchStore.getState().tabs.some(isDirty)) return warn("请先保存编辑器中的修改。");
    const state = useStudioStore.getState();
    const pending = sessionOf(state, "");
    if ((pending.draft || pending.attachments.length) && !confirm("切换工作树将清空新会话草稿和附件，继续？")) return;
    state.setWorkspace(dir);
    onClose();
  };
  const terminal = (dir: string) => {
    const state = useStudioStore.getState();
    state.setTerminalOpen(true, { cwd: dir });
    onClose();
  };
  return (
    <div className="min-h-0 space-y-4 overflow-auto py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="w-56"
          placeholder="新分支名"
          aria-label="新分支名"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button
          size="sm"
          disabled={busy || !name.trim() || existing}
          onClick={() => action("branch", name, "创建并切换到 " + name + "？")}
        >
          新建并切换
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !name.trim() || existing}
          onClick={() =>
            action("worktree", name, "从 HEAD 创建分支 " + name + " 和独立工作树？未提交的内容会留在原目录。")
          }
        >
          <GitFork />
          新建独立工作树
        </Button>
        {onCreateWorktreeAndOpen && (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || existing}
            onClick={() => onCreateWorktreeAndOpen(name)}
            title="创建独立 Worktree 分支并立即切换到该工作树开启新会话（留空分支名将自动生成）"
          >
            <GitFork />
            隔离工作树并开会话
          </Button>
        )}
        {existing && <span className="text-muted-foreground">分支已存在，请在下方选择。</span>}
      </div>
      <section aria-label="工作树列表">
        <div className="mb-1 flex items-center gap-2">
          <h3 className="font-semibold">工作树 · {trees.length}</h3>
          <span className="text-muted-foreground">各自拥有独立的文件和暂存区</span>
        </div>
        {data?.worktreeError && (
          <p role="alert" className="text-warning">
            {data.worktreeError}
          </p>
        )}
        {trees.map((w) => {
          const unavailable = w.bare || w.prunable;
          const label = w.detached ? "分离 HEAD" : w.bare ? "裸仓库" : w.branch;
          return (
            <div key={w.dir} className="flex flex-wrap items-center gap-2 border-b border-border py-2.5">
              <div className="min-w-0 flex-[1_1_16rem]">
                <div className="flex items-center gap-2">
                  <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono font-medium" title={label}>
                    {label}
                  </span>
                  {w.current && <Badge variant="success">当前</Badge>}
                  {w.main && <Badge variant="outline">主工作树</Badge>}
                  {w.locked && (
                    <Badge variant="warning" title={w.reason}>
                      已锁定
                    </Badge>
                  )}
                  {w.prunable && (
                    <Badge variant="warning" title={w.reason}>
                      路径失效
                    </Badge>
                  )}
                  {w.head && !/^0+$/.test(w.head) && (
                    <span className="font-mono text-muted-foreground">{w.head.slice(0, 8)}</span>
                  )}
                </div>
                <p className="mt-1 truncate font-mono text-muted-foreground" title={w.dir}>
                  {w.dir}
                </p>
                {w.reason && <p className="break-words text-warning">{w.reason}</p>}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || unavailable}
                  onClick={() => terminal(w.dir)}
                  aria-label={"打开终端 " + label}
                >
                  <Terminal />
                  打开终端
                </Button>
                {(!w.current || external) && (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={busy || unavailable}
                    onClick={() => openSession(w.dir)}
                  >
                    在此新建会话
                  </Button>
                )}
                {!w.main && !w.current && !unavailable && (
                  <>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={(w.locked ? "解锁工作树 " : "锁定工作树 ") + label}
                      title={w.locked ? "解除移除保护" : "锁定，防止移除或清理"}
                      onClick={() =>
                        manage(
                          w,
                          w.locked ? "unlock" : "lock",
                          (w.locked ? "解除该工作树的移除保护？" : "锁定该工作树以防止移除或清理？文件仍可编辑。") +
                            "\n" +
                            w.dir,
                        )
                      }
                    >
                      {w.locked ? <LockKeyholeOpen /> : <LockKeyhole />}
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      className="hover:text-destructive"
                      aria-label={"移除工作树 " + label}
                      title={external ? "请从会话项目管理工作树" : "只移除干净的工作树，保留分支"}
                      disabled={busy || w.locked || w.detached || external}
                      onClick={() =>
                        manage(
                          w,
                          "remove",
                          "移除工作树并删除该目录？分支 " + label + " 将保留。请先确认没有其他会话在使用它。\n" + w.dir,
                        )
                      }
                    >
                      <Trash2 />
                    </Button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </section>
      <section aria-label="本地分支列表">
        <h3 className="mb-1 font-semibold">本地分支 · {data?.branches.length ?? 0}</h3>
        {data?.branches.map((b) => {
          const tree = checkedOut.get(b);
          return (
            <div className="flex flex-wrap items-center gap-2 border-b border-border py-1.5" key={b}>
              <span className="mr-auto min-w-0 truncate font-mono" title={b}>
                {b}
              </span>
              {branch === b ? (
                <span className="text-muted-foreground">当前分支</span>
              ) : (
                <>
                  {tree ? (
                    <span className="text-muted-foreground" title={tree.dir}>
                      已在工作树中检出
                    </span>
                  ) : (
                    <>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        onClick={() => action("switch", b, "切换到 " + b + "？")}
                      >
                        切换
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || !!data.worktreeError}
                        aria-label={"为分支创建工作树 " + b}
                        onClick={() =>
                          action("worktree-existing", b, "在独立目录检出已有分支 " + b + "？当前工作区保持不变。")
                        }
                      >
                        <GitFork />
                        创建工作树
                      </Button>
                    </>
                  )}
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => action("merge", b, "快进合并 " + b + " 到 " + branch + "？")}
                  >
                    快进合并
                  </Button>
                </>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}
