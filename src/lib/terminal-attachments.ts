import { terminalBlock, type TerminalContext } from "../../shared/terminal-context";
import { sessionOf, useStudioStore } from "@/stores/useStudioStore";
import type { Attachment } from "./universal-api";

export function terminalAttachment(context: TerminalContext): Attachment {
  return {
    id: globalThis.crypto?.randomUUID?.() ?? "terminal-" + Date.now() + "-" + Math.random(),
    name: context.title,
    size: new TextEncoder().encode(context.text).length,
    mimeType: "text/plain",
    block: terminalBlock(context),
  };
}

export function stageTerminalContext(owner: number, context: TerminalContext): boolean {
  const state = useStudioStore.getState();
  const session = sessionOf(state);
  if (session.terminal?.id !== owner || !session.terminal.open) return false;
  state.setAttachments([...session.attachments, terminalAttachment(context)]);
  requestAnimationFrame(() => {
    if (sessionOf(useStudioStore.getState()).terminal?.id === owner)
      document.querySelector<HTMLTextAreaElement>('[data-testid="composer-input"]')?.focus();
  });
  return true;
}
