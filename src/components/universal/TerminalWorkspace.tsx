import React, { useCallback, useEffect, useRef, useState } from "react";
import { stageTerminalContext } from "@/lib/terminal-attachments";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Activity, ChevronDown, Columns2, GitBranch, PanelBottom, Pencil, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useStudioStore, type SessionTerminal } from "@/stores/useStudioStore";
import { useBrowserOcclusion } from "@/hooks/useBrowserOcclusion";
import { Input } from "@/components/ui/input";
import { parseWslDistro } from "@/lib/wsl-distro";
import { getGatewayBase } from "@/lib/gateway-auth";
import { normalizeCwd } from "@/lib/threads";
import { useGitStatusQuery } from "@/lib/acp-queries";
import { TerminalDrawer, clampTerminalGeom, defaultTerminalGeom, newPtyId, type TerminalGeom, type TerminalReport } from "./TerminalDrawer";

export interface TerminalWorkspaceProps {
  isOpen: boolean;
  terminal: SessionTerminal;
  cwd: string | null;
  tasks?: React.ReactNode;
}
interface TerminalWindowState {
  id: string;
  cwd: string;
  geom: TerminalGeom;
  title?: string;
  selected?: boolean;
  paired?: boolean;
}
// Different WSL distributions can have identical Linux paths but never share shells.
function projectKey(dir: string) {
  const distro = parseWslDistro(dir);
  return (distro ? "//wsl$/" + distro.toLowerCase() : "") + normalizeCwd(dir);
}
const gateway = getGatewayBase();
const storageKey = (owner: string) => "af-terminal-windows-v2:" + JSON.stringify([gateway, owner]);
function restore(key: string): TerminalWindowState[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (Array.isArray(value))
      return value.filter(
        (w) =>
          typeof w?.cwd === "string" &&
          typeof w.id === "string" &&
          w.id.startsWith("pty-") &&
          w.geom &&
          (w.title == null || typeof w.title === "string"),
      );
  } catch {}
  return [];
}
function newWindow(cwd: string, index: number): TerminalWindowState {
  const base = defaultTerminalGeom(window.innerWidth, window.innerHeight);
  const offset = (index % 6) * 26;
  return {
    cwd,
    id: newPtyId(),
    geom: clampTerminalGeom(
      { ...base, x: base.x - offset, y: Math.max(8, base.y - offset) },
      window.innerWidth,
      window.innerHeight,
    ),
  };
}

export const TerminalWorkspace: React.FC<TerminalWorkspaceProps> = ({ isOpen, terminal, cwd, tasks }) => {
  const key = storageKey(terminal.storageKey);
  const previousKey = useRef(terminal.restoreFrom ? storageKey(terminal.restoreFrom) : key);
  const [windows, setWindows] = useState(() => {
    const saved = restore(key);
    return saved.length || previousKey.current === key ? saved : restore(previousKey.current);
  });
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const update = useStudioStore((s) => s.updateTerminal);
  const onClose = () => update(terminal.id, { open: false });
  // Only the connected shell knows this value. Never persist it as a launch directory.
  const [reports, setReports] = useState<Record<string, TerminalReport>>({});
  const [showStatus, setShowStatus] = useState(false);
  const [sharing, setSharing] = useState(false);
  const conversationId = Number(terminal.storageKey);
  const report = useCallback((id: string, value: TerminalReport) => {
    setReports((prev) => ({ ...prev, [id]: value }));
  }, []);
  useEffect(() => {
    if (!isOpen) setShowStatus(false);
    if (!windows.length) setSharing(false);
  }, [isOpen, windows.length]);
  const [renaming, rename] = useState<{ id: string; title: string } | null>(null);
  const docked = !terminal.floating;
  useBrowserOcclusion(isOpen && terminal.floating);
  const [showTasks, setShowTasks] = useState(false);
  const [override, setOverride] = useState<string | null>(null);
  const request = terminal.request;
  const dir = (request ? request.cwd : override) || cwd || "";
  const project = projectKey(dir);
  const local = !!cwd && projectKey(cwd) === project;
  const tabs = windows.filter((w) => projectKey(w.cwd) === project);
  const current = tabs.find((w) => w.selected) ?? tabs[0];
  const partner = tabs.find((w) => w.paired && w !== current);
  const shellDir = current && reports[current.id]?.cwd;
  const rows = windows.map((w, i) => {
    const info = reports[w.id];
    return {
      id: w.id,
      title: w.title || "Shell " + (i + 1),
      state: info?.state ?? "尚未连接",
      shell: info?.shell,
      directory: (info?.cwd ? "当前目录 · " : "启动目录 · ") + (info?.cwd || w.cwd),
      restricted: info?.restricted,
      summary: info?.summary,
      resultShared: info?.resultShared,
      shareable: info?.shareable,
    };
  });
  const attachStatus = () => {
    const text = rows.map(({ title, state, shell, directory, summary, restricted }) =>
      [title, shell, state, summary && "上次执行 · " + summary, restricted && "NoNewPrivs 提权受限", directory].filter(Boolean).join(" · "),
    ).join("\n");
    if (stageTerminalContext(terminal.id, { title: "终端状态 · " + rows.length + " 个", text })) setShowStatus(false);
  };
  const gitDir = shellDir || dir;
  const git = useGitStatusQuery(gitDir, isOpen);
  const openGit = () => {
    if (git.isError || !git.data) return;
    void git.refetch();
    const repo = git.data.repo;
    const inSession = cwd && (projectKey(repo) === projectKey(cwd) || (local && gitDir === dir));
    useStudioStore.getState().setGitChangesOpen(true, null, inSession ? null : repo);
  };
  const select = (id: string, other?: string, added?: TerminalWindowState) => {
    setWindows((prev) =>
      (added ? [...prev, added] : prev).map((w) =>
        projectKey(w.cwd) === project ? { ...w, selected: w.id === id, paired: w.id === other } : w,
      ),
    );
  };
  const activate = (id: string) => select(id, id === partner?.id ? current?.id : partner?.id);
  const add = (split = false) => {
    const win = newWindow(dir, tabs.length);
    select(win.id, split ? current?.id : partner?.id, win);
  };
  const saveTitle = () => {
    if (!renaming) return;
    setWindows((prev) => prev.map((w) => (w.id === renaming.id ? { ...w, title: renaming.title.trim() } : w)));
    rename(null);
  };
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(windows));
      if (previousKey.current !== key) {
        sessionStorage.removeItem(previousKey.current);
        previousKey.current = key;
      }
    } catch {}
  }, [key, windows]);
  useEffect(() => {
    if (!isOpen) return;
    if (request && current) {
      setOverride(request.cwd);
      update(terminal.id, { request: undefined });
    }
    if (!current) {
      const win = newWindow(dir, 0);
      setWindows((prev) => (prev.some((w) => projectKey(w.cwd) === project) ? prev : [...prev, win]));
    }
  }, [isOpen, request, terminal.id, update, dir, project, current]);
  const close = (id: string) => {
    setReports((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setWindows((prev) => prev.filter((w) => w.id !== id));
    if (current?.id === id && partner) select(partner.id);
    if (tabs.length === 1) {
      setOverride(null);
      onClose();
    }
  };
  const toggleDock = () => update(terminal.id, { floating: docked });

  return (
    <section
      aria-label={isOpen ? "终端工作区" : undefined}
      className={!isOpen ? "hidden" : docked ? "@container relative flex h-full min-w-0 flex-col bg-card" : "contents"}
    >
      <Dialog open={isOpen && showStatus} onOpenChange={setShowStatus}>
        <DialogContent className="grid-cols-1 sm:max-w-lg">
          <DialogTitle>本会话的终端 · {rows.length}</DialogTitle>
          <DialogDescription>
            快照包含名称、Shell、目录、运行状态和最近执行摘要，不包含命令或输出。
          </DialogDescription>
          <ul className="max-h-[42dvh] divide-y divide-border overflow-y-auto text-xs">
            {rows.map((row) => (
              <li key={row.id} className="space-y-1 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.title}</span>
                  <span className="font-mono text-muted-foreground">{row.shell}</span>
                  <span className="ml-auto">{row.state}</span>
                  {sharing && row.shareable && <span className="text-primary">共享中</span>}
                </div>
                <div className="select-text break-all font-mono text-muted-foreground">{row.directory}</div>
                {row.summary && (
                  <p className="text-muted-foreground">
                    上次执行 · {row.summary}
                    {row.resultShared && <span className="ml-2 text-primary">本次输出已授权</span>}
                  </p>
                )}
                {row.restricted && <p className="text-warning">NoNewPrivs 限制了 sudo 提权，需要管理员权限时请使用系统终端。</p>}
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            开启共享后，支持内置 MCP 的智能体可以在本会话中查询所有在线 PTY 的状态，包括之后新建的终端。收起面板后仍有效，刷新页面后关闭。读取输出还需点击退出码，单独授权该次结果。
          </p>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="sm" variant="outline" aria-pressed={sharing}
              disabled={!sharing && (!conversationId || !rows.some((r) => r.shareable))}
              onClick={() => setSharing((value) => !value)}>
              {sharing ? "停止共享" : !conversationId ? "发送首条消息后可共享" : "共享实时状态"}
            </Button>
            <Button size="sm" disabled={!rows.length} onClick={attachStatus}>快照加入对话</Button>
          </div>
        </DialogContent>
      </Dialog>
      {docked && (
        <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border px-1.5 text-xs">
          <div className="flex min-w-0 shrink items-center gap-0.5 overflow-x-auto">
            <span className="mx-1 hidden whitespace-nowrap font-medium @[580px]:inline">终端</span>
            {git.data && !git.isError && (
              <Button
                size="xs"
                variant="ghost"
                aria-label="查看终端目录的 Git 变更"
                title={(shellDir ? "当前目录" : "启动目录") + "的 Git 变更 · " + git.data.repo}
                onClick={openGit}
              >
                <GitBranch />
                <span className="max-w-16 truncate font-mono @[660px]:max-w-32">{git.data.branch || "HEAD"}</span>
                {!!git.data.files.length && (
                  <span className="text-primary">
                    {git.data.files.length}
                    {git.data.truncated && "+"}
                  </span>
                )}
              </Button>
            )}
            {tabs.map((w, i) =>
              renaming?.id === w.id ? (
                <Input
                  key={w.id}
                  autoFocus
                  className="h-6 w-32 shrink-0 text-xs"
                  maxLength={32}
                  aria-label="终端名称"
                  placeholder={"Shell " + (i + 1)}
                  value={renaming.title}
                  onChange={(e) => rename({ id: w.id, title: e.target.value })}
                  onBlur={saveTitle}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Enter") saveTitle();
                    if (e.key === "Escape") rename(null);
                  }}
                />
              ) : (
                <Button
                  key={w.id}
                  aria-pressed={w === current}
                  size="xs"
                  variant={w === current ? "secondary" : "ghost"}
                  onClick={() => activate(w.id)}
                  onDoubleClick={() => rename({ id: w.id, title: w.title ?? "" })}
                  title={[reports[w.id]?.state, reports[w.id]?.cwd || w.cwd].filter(Boolean).join(" · ")}
                >
                  {reports[w.id]?.busy && <Activity className="text-primary" aria-hidden />}
                  <span className="max-w-36 truncate">{rows[windows.indexOf(w)].title}</span>
                </Button>
              ),
            )}
            {current && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="重命名终端"
                title="重命名终端"
                onClick={() => rename({ id: current.id, title: current.title ?? "" })}
              >
                <Pencil />
              </Button>
            )}
            <Button size="icon-xs" variant="ghost" aria-label="新建终端" onClick={() => add()}>
              <Plus />
            </Button>
            <Button
              size="icon-xs"
              variant={partner ? "secondary" : "ghost"}
              aria-pressed={!!partner}
              title="左右分屏"
              aria-label="左右分屏"
              onClick={() => {
                if (!current) return;
                const other = tabs.find((w) => w !== current);
                if (partner) select(current.id);
                else if (other) select(current.id, other.id);
                else add(true);
              }}
            >
              <Columns2 />
            </Button>
          </div>
          <div ref={setToolbar} className="@container flex min-w-24 flex-1 items-center overflow-x-auto" />
          <Button size="xs" variant={sharing ? "secondary" : "ghost"} title="查看本会话全部终端，附上状态快照或管理共享"
            aria-label="终端状态" onClick={() => setShowStatus(true)}>
            <Activity className={sharing ? "text-primary" : ""} />
            <span className="hidden @[640px]:inline">{sharing ? "共享中" : "状态"}</span>
          </Button>
          {!local && cwd && (
            <Button size="xs" variant="outline" onClick={() => setOverride(null)}>
              返回当前项目
            </Button>
          )}
          {tasks && local && (
            <Button size="xs" variant={showTasks ? "secondary" : "ghost"} onClick={() => setShowTasks((v) => !v)}>
              后台任务
            </Button>
          )}
          <Button size="xs" variant="ghost" aria-label="浮窗" title="切换为浮窗" onClick={toggleDock}>
            <PanelBottom />
            <span className="hidden @[580px]:inline">浮窗</span>
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            title="收起当前会话的终端（Ctrl+`）"
            aria-label="隐藏全部终端"
            onClick={onClose}
          >
            <ChevronDown />
          </Button>
        </div>
      )}
      {showTasks && docked && local && tasks && (
        <div className="max-h-32 overflow-auto border-b border-border">{tasks}</div>
      )}
      <div className={docked ? "flex min-h-0 flex-1 overflow-hidden" : "contents"}>
        {windows.map((win, i) => {
          const index = tabs.indexOf(win);
          const active = current === win;
          return (
            <TerminalDrawer
              key={win.id}
              windowId={win.id}
              label={rows[i].title}
              owner={terminal.id}
              onReport={report}
              onStatus={docked ? undefined : () => setShowStatus(true)}
              shareWith={sharing ? conversationId : undefined}
              active={active}
              prefill={active && isOpen ? request?.command : undefined}
              toolbar={docked && !partner && active ? toolbar : null}
              isOpen={isOpen && index >= 0 && (!docked || active || win === partner)}
              onClose={() => close(win.id)}
              cwd={win.cwd || null}
              docked={docked}
              onDock={toggleDock}
              zIndex={active ? 48 : 40 + Math.min(index, 5)}
              initialGeom={win.geom}
              onNewWindow={docked ? undefined : () => add()}
              onOpenGit={!docked && active && git.data && !git.isError ? openGit : undefined}
              onReturn={!docked && !local && cwd ? () => setOverride(null) : undefined}
              onActivate={() => {
                if (!active) activate(win.id);
              }}
              canSend={isOpen && local && index >= 0}
            />
          );
        })}
      </div>
    </section>
  );
};
