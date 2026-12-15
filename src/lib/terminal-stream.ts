import type { TerminalResult } from "../../shared/terminal-context";

// Old gateways emit a raw byte stream. Never infer completion from text
// printed by a program. Only the server's structured frame carries a result.
export async function* readTerminalStream(response: Response) {
  const framed = response.headers.get("content-type")?.startsWith("application/x-ndjson");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      const value = decoder.decode(chunk, { stream: !done });
      if (done && !value) break;
      if (!framed) {
        yield { data: value, result: undefined };
        continue;
      }
      const lines = (pending + value).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        yield JSON.parse(line) as { data: string; result?: TerminalResult };
      }
    }
    if (pending) throw new Error("终端结果传输不完整");
  } finally {
    await reader.cancel().catch(() => {});
  }
}
