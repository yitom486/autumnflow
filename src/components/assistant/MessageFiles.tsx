import React, { createContext, useContext } from "react";
import { FileText, Paperclip } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { openFile } from "@/lib/workbench-actions";
import { resolveFileReference } from "@/lib/file-references";
import type { DurablePromptBlock } from "../../../shared/durable-types";
import { terminalContext } from "../../../shared/terminal-context";

export const MessageWorkspace = createContext<string | null>(null);

export interface MessageFileContextValue {
  cwd: string | null;
  currentFilePath?: string | null;
  extraRoots?: readonly string[];
}

export const MessageFileContext = createContext<MessageFileContextValue | null>(null);

export function useMessageFileContext(): MessageFileContextValue {
  const rich = useContext(MessageFileContext);
  const legacyCwd = useContext(MessageWorkspace);
  if (rich) return rich;
  return { cwd: legacyCwd };
}

export function MessageFileLink({ value, children }: { value: string; children: React.ReactNode }) {
  const ctx = useMessageFileContext();
  const target = ctx.cwd
    ? resolveFileReference(value, {
        cwd: ctx.cwd,
        currentFilePath: ctx.currentFilePath,
        extraRoots: ctx.extraRoots,
      })
    : null;
  if (!ctx.cwd || !target) return <span className="select-text" title={value}>{children}</span>;

  if (target.kind === "external") {
    const label = target.absPath + (target.line ? ":" + target.line : "");
    return (
      <Button
        type="button"
        variant="link"
        size="xs"
        title={"在应用内打开本地文件 " + label}
        data-external-file-reference={label}
        className="inline h-auto max-w-full select-text whitespace-normal rounded-sm border-0 px-0 py-0 text-left align-baseline text-[inherit] font-medium underline decoration-primary/40 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-primary"
        onClick={() => void openFile(target.cwd, target.path, { line: target.line, external: true })}
      >
        <FileText className="mr-0.5 inline-block align-text-bottom" aria-hidden />
        {children}
      </Button>
    );
  }

  const label = target.path + (target.line ? ":" + target.line : "");
  return (
    <Button
      type="button"
      variant="link"
      size="xs"
      title={"在编辑器中打开 " + label}
      data-file-reference={label}
      className="inline h-auto max-w-full select-text whitespace-normal rounded-sm border-0 px-0 py-0 text-left align-baseline text-[inherit] font-medium underline decoration-primary/40 underline-offset-2 [overflow-wrap:anywhere] hover:decoration-primary"
      onClick={() => void openFile(target.cwd, target.path, { line: target.line })}
    >
      <FileText className="mr-0.5 inline-block align-text-bottom" aria-hidden />
      {children}
    </Button>
  );
}

export function MessageAttachments({ parts }: { parts: DurablePromptBlock[] }) {
  return parts.map((part, index) => {
    if ((part.type !== "resource" && part.type !== "resource_link") || terminalContext(part)) return null;
    // The composer uses file:/// + display name for uploads too. It is not
    // evidence of a real local path. Show the original snapshot independently.
    const name = (part.type === "resource_link" && part.name) || part.uri.replace(/^file:\/\/\//i, "");
    if (part.type === "resource" && part.text != null) {
      return (
        <Dialog key={index}>
          <DialogTrigger render={<Button type="button" size="xs" variant="outline" className="max-w-full shrink" />}>
            <Paperclip aria-hidden />
            <span className="max-w-60 truncate" title={name}>{name}</span>
          </DialogTrigger>
          <DialogContent className="min-w-0 grid-cols-1 sm:max-w-2xl">
            <DialogTitle className="break-all pr-6">{name}</DialogTitle>
            <DialogDescription>随消息发送的文件快照</DialogDescription>
            <pre className="max-h-[55dvh] select-text overflow-auto rounded-md bg-muted p-3 font-mono text-xs">{part.text}</pre>
          </DialogContent>
        </Dialog>
      );
    }
    return (
      <span key={index} className="inline-flex min-w-0 items-center gap-1 rounded-md border border-border bg-muted px-2 py-1 text-xs">
        <Paperclip className="size-3" aria-hidden />
        {/^https?:\/\//i.test(part.uri)
          ? <a href={part.uri} target="_blank" rel="noopener noreferrer" className="truncate underline">{name}</a>
          : <span className="truncate" title={part.uri}>{name}</span>}
      </span>
    );
  });
}
