import React from "react";
import { AcpStandaloneMarkdown } from "@/components/assistant/AcpMarkdown";
import { cn } from "@/lib/utils";

export function Markdown({ text, className }: { text: string; className?: string }) {
  return <AcpStandaloneMarkdown content={text} className={cn("text-sm", className)} />;
}
