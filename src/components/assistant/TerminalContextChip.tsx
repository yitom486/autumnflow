import { Terminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { TerminalContext } from "../../../shared/terminal-context";

export function TerminalContextChip({ context, onRemove }: { context: TerminalContext; onRemove?: () => void }) {
  return (
    <span data-terminal-context className="inline-flex max-w-full items-center rounded-md border border-border bg-muted/60 align-middle">
      <Dialog>
        <DialogTrigger render={<Button type="button" size="xs" variant="ghost" className="min-w-0 shrink" />}>
          <Terminal className="text-primary" />
          <span className="max-w-52 truncate">{context.title}</span>
        </DialogTrigger>
        <DialogContent className="min-w-0 grid-cols-1 sm:max-w-2xl">
          <DialogTitle className="pr-6">{context.title}</DialogTitle>
          <DialogDescription className="break-all">
            {[context.shell, context.cwd, onRemove ? "发送时将附上以下完整原文" : "随消息发送的原文"].filter(Boolean).join(" · ")}
          </DialogDescription>
          <pre className="max-h-[55dvh] select-text overflow-auto rounded-md bg-muted p-3 font-mono text-xs">{context.text}</pre>
        </DialogContent>
      </Dialog>
      {onRemove && (
        <Button type="button" variant="ghost" size="icon-xs" aria-label={"移除 " + context.title} onClick={onRemove}>
          <X />
        </Button>
      )}
    </span>
  );
}
