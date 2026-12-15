import { lazy, Suspense, useLayoutEffect, type ReactNode } from "react";
import { usePanelRef } from "react-resizable-panels";
import { useShallow } from "zustand/react/shallow";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { useActiveSession, useStudioStore } from "@/stores/useStudioStore";

const TerminalWorkspace = lazy(() =>
  import("@/components/universal/TerminalWorkspace").then(({ TerminalWorkspace }) => ({ default: TerminalWorkspace })),
);

interface Props {
  children: ReactNode;
  cwd: string | null;
  tasks: ReactNode;
}

export function SessionWorkspace({ children, cwd, tasks }: Props) {
  const panel = usePanelRef();
  const current = useActiveSession((s) => s.terminal);
  const update = useStudioStore((s) => s.updateTerminal);
  // Keep mounted shells alive without subscribing to composer/scroll updates.
  const terminals = useStudioStore(
    useShallow((s) => Object.values(s.sessions).flatMap((session) => (session.terminal ? [session.terminal] : []))),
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
