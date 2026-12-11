import React, { memo, type PropsWithChildren } from "react";
import { TextMessagePartProvider, useAuiState, useMessagePartText } from "@assistant-ui/react";

/**
 * Keep the text subtree keyed to logical part identity (`messageId:partId`),
 * not its shifting array index when tool calls are inserted above it.
 *
 * NOTE: Initial snapshot vs. live delta reveal is owned solely by
 * `useSmoothStreamText` (which initializes `displayedLen = text.length` on
 * mount and only eases newly appended deltas). Do NOT flip `isRunning` from
 * `false -> true` across mount/layout-effect here — doing so previously forced
 * `Streamdown` to unmount `"static"` and remount `"streaming"`, replaying all
 * existing text whenever the user switched back to an active conversation.
 */
export const StableTextPart = ({ children }: PropsWithChildren) => {
  const messageId = useAuiState((s) => s.message.id);
  const part = useMessagePartText();
  const partId = (part as { id?: string }).id ?? "body-0";
  const revealKey = `${messageId}:${partId}`;
  return (
    <StableTextScope key={revealKey} text={part.text} running={part.status.type === "running"}>
      {children}
    </StableTextScope>
  );
};

const StableTextScope = memo(
  ({ text, running, children }: PropsWithChildren<{ text: string; running: boolean }>) => (
    <TextMessagePartProvider text={text} isRunning={running}>
      {children}
    </TextMessagePartProvider>
  ),
);
