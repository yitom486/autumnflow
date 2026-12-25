import { lazy, Suspense, useLayoutEffect, useMemo, type ReactNode } from "react";
import { usePanelRef } from "react-resizable-panels";
import { useShallow } from "zustand/react/shallow";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { useActiveSession, useStudioStore, type SessionTerminal } from "@/stores/useStudioStore";

const TerminalWorkspace = lazy(() =>
  import("@/components/universal/TerminalWorkspace").then(({ TerminalWorkspace }) => ({ default: TerminalWorkspace })),
);

/**
 * Maximum number of hidden background session terminals kept mounted simultaneously.
 * Evicted hidden terminals cleanly close their WebSocket so the server enters its
 * 3-minute PTY grace window (allowing seamless reconnect on quick return, and
 * automatic OS shell cleanup if abandoned).
 */
export const MAX_MOUNTED_BACKGROUND_TERMINALS = 3;

export function selectMountedTerminals(
  terminals: readonly SessionTerminal[],
  active: SessionTerminal | undefined,
  maxBackground = MAX_MOUNTED_BACKGROUND_TERMINALS,
): SessionTerminal[] {
  const pinned: SessionTerminal[] = [];
  const background: SessionTerminal[] = [];
  for (const terminal of terminals) {
    if (terminal === active || (terminal.open && terminal.floating)) {
      pinned.push(terminal);
    } else {
      background.push(terminal);
    }
  }
  background.sort(
    (a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || b.id - a.id,
  );
  const kept = [...pinned, ...background.slice(0, Math.max(0, maxBackground))];
  kept.sort((a, b) => a.id - b.id);
  return kept;
}

interface Props {
  children: ReactNode;
  cwd: string | null;
  tasks: ReactNode;
}

export function SessionWorkspace({ children, cwd, tasks }: Props) {
  const panel = usePanelRef();
  const current = useActiveSession((s) => s.terminal);
  const update = useStudioStore((s) => s.updateTerminal);
  // Keep recently used shells alive (bounded LRU) without subscribing to composer/scroll updates.
  const allTerminals = useStudioStore(
    useShallow((s) => Object.values(s.sessions).flatMap((session) => (session.terminal ? [session.terminal] : []))),
  );
  const terminals = useMemo(
    () => selectMountedTerminals(allTerminals, current),
    [allTerminals, current],
  );
  const docked = current?.open && !current.floating;

  useLayoutEffect(() => {
    if (!docked) panel.current?.collapse();
    else panel.current?.resize(current.height ? current.height + "%" : Math.min(240, window.innerHeight * 0.22));
  }, [panel, docked, current?.id, current?.height]);

  return (
    <ResizablePanelGroup
      orientation="vertical"
      id="session-workspace"
      onLayoutChanged={(layout, meta) => {
        if (!meta.isUserInteraction || !docked) return;
        update(current.id, layout.terminal ? { height: layout.terminal } : { open: false });
      }}
    >
      <ResizablePanel id="conversation" minSize="45%">
        <div className="flex h-full min-w-0 flex-col">{children}</div>
      </ResizablePanel>
      <ResizableHandle
        aria-label="调整终端高度"
        disabled={!docked}
        className={docked ? "hover:bg-primary/60" : "hidden"}
      />
      <ResizablePanel
        id="terminal"
        panelRef={panel}
        collapsible
        collapsedSize={0}
        defaultSize={0}
        minSize="128px"
        maxSize="55%"
      >
        <Suspense fallback={null}>
          {terminals.map((terminal) => (
            <TerminalWorkspace
              key={terminal.id}
              terminal={terminal}
              isOpen={terminal === current && terminal.open}
              cwd={cwd}
              tasks={terminal === current ? tasks : null}
            />
          ))}
        </Suspense>
      </ResizablePanel>
    </ResizablePanelGroup>
  );
}
