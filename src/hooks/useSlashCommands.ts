import { useCallback } from "react";
import { parseLocalCommand, resolveMode, mergeCommands, type SlashCommand } from "@/lib/slash-commands";
import type { ModeState } from "@/stores/studio/types";
import { reportError } from "@/lib/error-bus";

export interface UseSlashCommandsOptions {
  availableCommands: SlashCommand[];
  modes: ModeState | null;
  isStreaming: boolean;
  onSetMode: (modeId: string) => Promise<void>;
  onClearView: () => void;
  onCompact?: (instructions?: string | null) => Promise<void>;
  onNotify?: (message: string) => void;
}

/**
 * Local built-in slash commands (`/mode`, `/clear`, `/help`, `/compact`).
 * Agent-advertised commands arrive live over Chord (`ConversationView.meta.availableCommands`)
 * and pass straight through to `ConversationView.send`.
 */
export function useSlashCommands({
  availableCommands,
  modes,
  isStreaming,
  onSetMode,
  onClearView,
  onCompact,
  onNotify,
}: UseSlashCommandsOptions) {
  const notify = useCallback(
    (msg: string) => {
      if (onNotify) onNotify(msg);
      else console.info("[SlashCommand]", msg);
    },
    [onNotify],
  );

  const runLocal = useCallback(
    (text: string): boolean => {
      const cmd = parseLocalCommand(text, availableCommands);
      if (!cmd) return false;

      if (cmd.name === "clear") {
        if (isStreaming) {
          notify("生成中无法新建空白对话，请先停止当前轮次。");
        } else {
          onClearView();
        }
        return true;
      }

      if (cmd.name === "mode") {
        const list = modes?.availableModes || [];
        if (!list.length) {
          notify("/mode：该会话没有可切换的模式。");
          return true;
        }
        const target = resolveMode(cmd.arg, list);
        if (!target) {
          const desc = list
            .map(
              (m) =>
                `${m.id}${m.name && m.name !== m.id ? `（${m.name}）` : ""}${m.id === modes?.currentModeId ? " ← 当前" : ""}`,
            )
            .join("、");
          notify(`${cmd.arg ? `未找到模式「${cmd.arg}」。` : ""}可用模式：${desc}`);
          return true;
        }
        void onSetMode(target.id)
          .then(() => notify(`已切换到模式 ${target.name || target.id}。`))
          .catch((err) => reportError("SlashMode", err));
        return true;
      }

      if (cmd.name === "compact" && onCompact) {
        if (isStreaming) {
          notify("生成中无法压缩上下文，请先停止。");
        } else {
          void onCompact(cmd.arg || null).catch((err) => reportError("SlashCompact", err));
        }
        return true;
      }

      if (cmd.name === "help") {
        const all = mergeCommands(availableCommands);
        notify(
          all.length
            ? all
                .map(
                  (c) =>
                    `/${c.name}${c.hint ? ` <${c.hint}>` : ""}${c.local ? (c.kind === "prompt" ? "（视图）" : "（本地）") : ""} ${c.description || ""}`,
                )
                .join("\n")
            : "该智能体暂未提供命令。",
        );
        return true;
      }

      return false;
    },
    [availableCommands, isStreaming, modes, notify, onClearView, onCompact, onSetMode],
  );

  return { runLocal };
}
