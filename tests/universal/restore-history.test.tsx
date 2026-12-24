import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRestoreHistory } from "../../src/hooks/useRestoreHistory";
import { useStudioStore } from "../../src/stores/useStudioStore";

import type { HistoryDirection, TranscriptWindowDto } from "../../shared/contracts";
import { projectTranscriptAndLiveToMessages } from "../../src/lib/durable-view-adapter";

function page(start: number, length = 40): TranscriptWindowDto {
  return {
    oldestEntryId: start, hasEarlier: start > 1,
    entries: Array.from({ length }, (_, i) => ({
      id: start + i, conversationId: 1, kind: "af.system" as const,
      data: { text: "line " + (start + i), createdAt: 1, kind: null },
    })),
  };
}
const tail = page(401, 60);
const messages = projectTranscriptAndLiveToMessages(tail, undefined);
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  const state = useStudioStore.getState();
  state.resetStudio();
  state.setActiveConversationId(1);
  state.setScroll("1", { top: 18, pinned: false, anchor: { messageId: "entry-221", entryId: 221, offset: 0 } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  useStudioStore.getState().resetStudio();
});

function Thread({ read }: { read: (id: number, direction: HistoryDirection) => Promise<TranscriptWindowDto> }) {
  const history = useRestoreHistory(messages, true, tail, undefined, read);
  return <>
    {history.threadMessages.map((m) => <p key={m.id}>{m.content}</p>)}
    {history.keepLatest && <button onClick={history.keepLatest}>留在最新</button>}
    {history.hasEarlier && <button onClick={history.loadEarlier}>上页</button>}
    {history.hasNewer && <button onClick={history.loadNewer}>下页</button>}
  </>;
}

it("keeps recent messages readable and discards a late bookmark after cancellation", async () => {
  let finish!: (window: TranscriptWindowDto) => void;
  const read = () => new Promise<TranscriptWindowDto>((resolve) => { finish = resolve; });
  await act(async () => root.render(<Thread read={read} />));
  expect(container.textContent).toContain("line 460");
  await act(async () => container.querySelector("button")!.click());
  await act(async () => finish(page(201)));
  expect(container.textContent).not.toContain("line 221");
});

it("reads the bookmark once without filling the gap to the live tail", async () => {
  const read = vi.fn(async () => page(201));
  await act(async () => root.render(<Thread read={read} />));
  expect(read.mock.calls).toEqual([[221, "around"]]);
  expect(container.lastElementChild?.textContent).toBe("下页");
  expect(container.textContent).not.toContain("line 460");
});

it("evicts distant pages and reads them back in order on reversing direction", async () => {
  const read = async (id: number, direction: HistoryDirection) =>
    page(direction === "around" ? id - 20 : direction === "before" ? id - 40 : id + 1);
  await act(async () => root.render(<Thread read={read} />));
  for (const label of ["上页", "上页", "上页", "下页"]) {
    await act(async () => Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!.click());
  }
  expect(Array.from(container.querySelectorAll("p"), (p) => p.textContent)).toEqual(
    Array.from({ length: 120 }, (_, i) => "line " + (121 + i)),
  );
});
