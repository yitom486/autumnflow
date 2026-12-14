import React, { useEffect, useState } from "react";
import { Columns2, PanelBottom, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useStudioStore } from "@/stores/useStudioStore";
import { normalizeCwd } from "@/lib/threads";
import { useGitStatusQuery } from "@/lib/acp-queries";
import { TerminalDrawer, clampTerminalGeom, defaultTerminalGeom, newPtyId, type TerminalGeom } from "./TerminalDrawer";

export interface TerminalWorkspaceProps {
  isOpen: boolean;
  onClose: () => void;
  cwd: string | null;
  tasks?: React.ReactNode;
}
interface TerminalWindowState {
  id: string;
  cwd: string;
  geom: TerminalGeom;
}
const key = "af-terminal-windows-v1";
function restore(): TerminalWindowState[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
    if (Array.isArray(value))
      return value.filter(
        (w) => typeof w?.cwd === "string" && typeof w.id === "string" && w.id.startsWith("pty-") && w.geom,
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

export const TerminalWorkspace: React.FC<TerminalWorkspaceProps> = ({ isOpen, onClose, cwd, tasks }) => {
  const [windows, setWindows] = useState(restore);
  const [focused, focus] = useState<Record<string, string>>({});
  const [split, setSplit] = useState(false);
  const [docked, dock] = useState(() => localStorage.getItem("af-terminal-layout") !== "floating");
  const [showTasks, setShowTasks] = useState(false);
  const requested = useStudioStore((s) => s.terminalCwd);
  const [override, setOverride] = useState<{ owner: string | null; dir: string } | null>(null);
  const dir = requested || (override?.owner === cwd ? override.dir : null) || cwd || "";
  const project = normalizeCwd(dir);
  const tabs = windows.filter((w) => normalizeCwd(w.cwd) === project);
  const current = tabs.find((w) => w.id === focused[project]) ?? tabs[0];
  const branch = useGitStatusQuery(dir, isOpen && docked).data?.branch;
  const activate = (id: string) => focus((prev) => ({ ...prev, [project]: id }));
  const add = () => {
    const win = newWindow(dir, tabs.length);
    setWindows((prev) => [...prev, win]);
    activate(win.id);
  };
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(windows));
    } catch {}
  }, [windows]);
  useEffect(() => {
    if (!isOpen) {
      setOverride(null);
      return;
    }
    if (requested) {
      setOverride({ owner: cwd, dir: requested });
      useStudioStore.getState().setTerminalCwd(null);
    }
    if (!current) {
      const win = newWindow(dir, 0);
      setWindows((prev) => (prev.some((w) => normalizeCwd(w.cwd) === project) ? prev : [...prev, win]));
    }
  }, [isOpen, requested, dir, cwd, project, current]);
  const close = (id: string) => {
    setWindows((prev) => prev.filter((w) => w.id !== id));
    if (tabs.length === 1) onClose();
  };
  const toggleDock = () => {
    localStorage.setItem("af-terminal-layout", docked ? "floating" : "docked");
    dock(!docked);
  };
  const partner = tabs.find((w) => w.id !== current?.id);
  return (
    <section
      aria-label="终端工作区"
      className={
        !isOpen
          ? "hidden"
          : docked
            ? "relative flex h-[36dvh] min-h-44 shrink-0 flex-col border-t border-border bg-card"
            : "contents"
      }
    >
      {docked && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1 text-xs">
          <span className="mx-2 whitespace-nowrap font-medium">终端</span>
          {branch && <span className="mr-2 max-w-32 shrink-0 truncate font-mono text-muted-foreground">{branch}</span>}
          {tabs.map((w, i) => (
            <Button
              key={w.id}
              aria-pressed={w === current}
              size="xs"
              variant={w === current ? "secondary" : "ghost"}
              onClick={() => activate(w.id)}
              title={w.cwd}
            >
              Shell {i + 1}
            </Button>
          ))}
          <Button size="icon-xs" variant="ghost" aria-label="新建终端" onClick={add}>
            <Plus />
          </Button>
          <Button
            size="icon-xs"
            variant={split ? "secondary" : "ghost"}
            title="左右分屏"
            aria-label="左右分屏"
            onClick={() => {
              if (!partner) add();
              setSplit(!split || !partner);
            }}
          >
            <Columns2 />
          </Button>
          <div className="flex-1" />
          {dir !== cwd && cwd && (
            <Button size="xs" variant="outline" onClick={() => setOverride(null)}>
              返回当前项目
            </Button>
          )}
          {tasks && (
            <Button size="xs" variant={showTasks ? "secondary" : "ghost"} onClick={() => setShowTasks((v) => !v)}>
              后台任务
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={toggleDock}>
            <PanelBottom />
            浮窗
          </Button>
          <Button size="icon-xs" variant="ghost" title="隐藏全部终端" aria-label="隐藏全部终端" onClick={onClose}>
            <X />
          </Button>
        </div>
      )}
      {showTasks && docked && tasks && <div className="max-h-32 overflow-auto border-b border-border">{tasks}</div>}
      <div className={docked ? "flex min-h-0 flex-1 overflow-hidden" : "contents"}>
        {windows.map((win) => {
          const index = tabs.indexOf(win);
          const active = current === win;
          return (
            <TerminalDrawer
              key={win.id}
              windowId={win.id}
              label={"#" + (index + 1)}
              active={active}
              isOpen={isOpen && index >= 0 && (!docked || active || (split && win === partner))}
              onClose={() => close(win.id)}
              cwd={win.cwd || null}
              docked={docked}
              onDock={toggleDock}
              zIndex={active ? 48 : 40 + Math.min(index, 5)}
              initialGeom={win.geom}
              onNewWindow={docked ? undefined : add}
              onActivate={() => {
                if (!active) activate(win.id);
              }}
              canSend={!!cwd && normalizeCwd(cwd) === project}
            />
          );
        })}
      </div>
    </section>
  );
};
