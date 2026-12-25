import { randomUUID } from "node:crypto";
import {
  toStrictJson,
  type BackgroundTaskItem,
  type DurableToolCall,
  type TurnEntryData,
} from "../../shared/durable-types";
import {
  AutumnFlowDurableKernel,
  TurnEventProjector,
  extractTextFromContent,
} from "../durable";
import { BackgroundTaskRegistry, truncateTaskPreview } from "./background-tasks";

export interface ActiveSubagentTurn {
  childExternalId: string;
  conversationId: number | null;
  turnId: string | null;
  projector: TurnEventProjector | null;
  pending: Record<string, unknown>[];
  ready: Promise<void>;
}

export interface ChildSessionInfo {
  childExternalId: string;
  parentExternalId: string;
  title: string | null;
}

/** Late ACP updates after a turn settles are durable transcript messages, not drops. */
interface IdleUpdateBuffer {
  text: string;
  thought: string;
  startedAt: number;
  lastAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  messageId: string | null;
  toolCalls: Map<string, DurableToolCall>;
}

const IDLE_UPDATE_FLUSH_MS = 900;
const MAX_COMPLETED_IDLE_MESSAGES = 100;

export interface IdleUpdateRouterHost {
  readonly kernel: AutumnFlowDurableKernel;
  readonly backgroundTasks: BackgroundTaskRegistry;
  triggerBackgroundWakeup(
    conversationId: number,
    task: BackgroundTaskItem,
    fullOutput?: string | null,
  ): Promise<void>;
}

/**
 * Buffers late ACP updates that arrive outside active prompt turns and routes
 * OpenCode child-session subagent streams into child durable conversations.
 */
export class IdleUpdateRouter {
  private readonly host: IdleUpdateRouterHost;
  private readonly idleBuffers = new Map<number, IdleUpdateBuffer>();
  private readonly completedIdleMessages = new Map<number, Set<string>>();
  private readonly idleChildConversations = new Map<string, Promise<number>>();
  private readonly idleChildParentTasks = new Map<
    number,
    { parentConversationId: number; taskId: string }
  >();

  constructor(host: IdleUpdateRouterHost) {
    this.host = host;
  }

  /**
   * Preserve content that arrives after the prompt turn has settled.
   *
   * ACP normally scopes session/update to a prompt turn, but background agents
   * and Codex item/completed notifications can arrive late. Dropping them makes
   * the UI lose real work, so buffer them into a synthetic assistant turn and
   * commit it after a short quiet period.
   */
  captureIdleUpdate(conversationId: number, update: Record<string, unknown>): boolean {
    const kind = String(update.sessionUpdate ?? update.type ?? "");
    const now = this.host.kernel.now();

    if (kind === "agent_message_item") {
      const phase = typeof update.phase === "string" ? update.phase : "";
      const messageId = typeof update.messageId === "string" ? update.messageId : null;
      if (messageId && this.wasIdleMessageCompleted(conversationId, messageId)) return true;
      if (phase === "started") {
        const buffer = this.ensureIdleBuffer(conversationId);
        buffer.lastAt = now;
        this.syncIdleStreamBackgroundTask(conversationId, buffer);
        return true;
      }
      if (phase !== "completed") return false;
      const text = typeof update.text === "string" ? update.text : "";
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.messageId = messageId;
      if (text) buffer.text = text;
      if (messageId) this.markIdleMessageCompleted(conversationId, messageId);
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, 0);
      return true;
    }

    if (kind === "agent_message_chunk") {
      const messageId = typeof update.messageId === "string" ? update.messageId : null;
      if (messageId && this.wasIdleMessageCompleted(conversationId, messageId)) return true;
      const text = extractTextFromContent(update.content ?? update.text);
      if (!text) return true;
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.messageId = messageId;
      buffer.text += text;
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    if (kind === "agent_thought_chunk") {
      const text = extractTextFromContent(update.content ?? update.text);
      if (!text) return true;
      const buffer = this.ensureIdleBuffer(conversationId);
      buffer.thought += text;
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const buffer = this.ensureIdleBuffer(conversationId);
      this.captureIdleToolCall(buffer, update, now);
      buffer.lastAt = now;
      this.syncIdleStreamBackgroundTask(conversationId, buffer);
      this.scheduleIdleFlush(conversationId, buffer, IDLE_UPDATE_FLUSH_MS);
      return true;
    }

    return false;
  }

  private captureIdleToolCall(
    buffer: IdleUpdateBuffer,
    update: Record<string, unknown>,
    now: number,
  ): void {
    const id =
      (typeof update.toolCallId === "string" && update.toolCallId) ||
      (typeof update.id === "string" && update.id) ||
      `bg-tool-${randomUUID()}`;
    const previous = buffer.toolCalls.get(id);
    const rawStatus =
      typeof update.status === "string" ? update.status : previous?.status ?? "running";
    const status: DurableToolCall["status"] =
      rawStatus === "pending" ||
      rawStatus === "in_progress" ||
      rawStatus === "running" ||
      rawStatus === "completed" ||
      rawStatus === "failed" ||
      rawStatus === "cancelled"
        ? rawStatus
        : "running";
    const terminal = status === "completed" || status === "failed" || status === "cancelled";
    const title =
      (typeof update.title === "string" && update.title) ||
      (typeof update.name === "string" && update.name) ||
      previous?.title ||
      "后台工具调用";
    buffer.toolCalls.set(id, {
      id,
      title,
      kind: typeof update.kind === "string" ? update.kind : previous?.kind ?? null,
      name: typeof update.name === "string" ? update.name : previous?.name ?? null,
      status,
      startedAt: previous?.startedAt ?? now,
      completedAt: terminal ? now : null,
      rawInput: toStrictJson(update.rawInput ?? previous?.rawInput ?? null),
      locations: previous?.locations ?? [],
      rawOutput: toStrictJson(update.rawOutput ?? previous?.rawOutput ?? null),
      rawError: toStrictJson(update.rawError ?? previous?.rawError ?? null),
      content: previous?.content ?? [],
      outputOverflow: null,
      exitCode:
        typeof update.exitCode === "number" ? update.exitCode : previous?.exitCode ?? null,
      subagentId: previous?.subagentId ?? null,
      subagentLabel: previous?.subagentLabel ?? null,
    });
  }

  private ensureIdleBuffer(conversationId: number): IdleUpdateBuffer {
    const existing = this.idleBuffers.get(conversationId);
    if (existing) return existing;
    const now = this.host.kernel.now();
    const buffer: IdleUpdateBuffer = {
      text: "",
      thought: "",
      startedAt: now,
      lastAt: now,
      timer: null,
      messageId: null,
      toolCalls: new Map(),
    };
    this.idleBuffers.set(conversationId, buffer);
    return buffer;
  }

  private scheduleIdleFlush(
    conversationId: number,
    buffer: IdleUpdateBuffer,
    delayMs: number,
  ): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      buffer.timer = null;
      void this.flushIdleBuffer(conversationId);
    }, delayMs);
    buffer.timer.unref?.();
  }

  async flushIdleBuffer(conversationId: number): Promise<void> {
    const buffer = this.idleBuffers.get(conversationId);
    if (!buffer) return;
    this.idleBuffers.delete(conversationId);
    if (buffer.timer) clearTimeout(buffer.timer);
    this.host.backgroundTasks.remove(conversationId, "idle-stream");
    if (!buffer.text.trim() && !buffer.thought.trim() && buffer.toolCalls.size === 0) return;

    const now = this.host.kernel.now();
    const data: TurnEntryData = {
      turnId: `bg-${randomUUID()}`,
      externalTurnId: null,
      userEntryId: null,
      status: "done",
      stopReason: "background",
      errorMessage: null,
      errorKind: null,
      errorNextAction: null,
      text: buffer.text,
      progressText: null,
      thought: buffer.thought || null,
      thoughtTiming: buffer.thought
        ? { startedAt: buffer.startedAt, completedAt: now }
        : null,
      toolCalls: [...buffer.toolCalls.values()],
      plan: [],
      contentBlocks: [],
      artifacts: [],
      images: [],
      usage: null,
      model: null,
      mode: null,
      startedAt: buffer.startedAt,
      completedAt: now,
    };
    try {
      await this.host.kernel.appendImportedEntries(conversationId, [{ kind: "af.turn", data }]);
    } catch (err) {
      console.error(
        `[RuntimeManager] Failed to persist idle background message for conv ${conversationId}:`,
        err,
      );
    }

    const parentRef = this.idleChildParentTasks.get(conversationId);
    if (parentRef) {
      this.idleChildParentTasks.delete(conversationId);
      const prevParentTask = this.host.backgroundTasks.get(
        parentRef.parentConversationId,
        parentRef.taskId,
      );
      const shouldWakeup = Boolean(prevParentTask?.notifyOnExit);
      const updated = this.host.backgroundTasks.update(
        parentRef.parentConversationId,
        parentRef.taskId,
        (prev) => ({
          ...prev,
          status: "completed",
          updatedAt: now,
          completedAt: now,
          summary: "后台子会话已完成输出",
          preview: truncateTaskPreview(buffer.text || buffer.thought || prev.preview),
          notifyOnExit: false,
        }),
      );
      if (shouldWakeup && updated) {
        void this.host.triggerBackgroundWakeup(
          parentRef.parentConversationId,
          updated,
          buffer.text || buffer.thought || null,
        );
      }
    }
  }

  clearIdleBuffer(conversationId: number): void {
    const buffer = this.idleBuffers.get(conversationId);
    if (buffer?.timer) clearTimeout(buffer.timer);
    this.idleBuffers.delete(conversationId);
    this.completedIdleMessages.delete(conversationId);
    this.host.backgroundTasks.remove(conversationId, "idle-stream");
  }

  async flushAllIdleBuffers(): Promise<void> {
    await Promise.allSettled([...this.idleBuffers.keys()].map((id) => this.flushIdleBuffer(id)));
  }

  clearChildTracking(): void {
    this.idleChildConversations.clear();
    this.idleChildParentTasks.clear();
  }

  private syncIdleStreamBackgroundTask(conversationId: number, buffer: IdleUpdateBuffer): void {
    const toolList = [...buffer.toolCalls.values()];
    const latestTool = toolList.length > 0 ? toolList[toolList.length - 1] : null;
    const preview = truncateTaskPreview(
      buffer.text || buffer.thought || (latestTool ? `工具：${latestTool.title}` : null),
    );
    const title =
      latestTool && !buffer.text.trim()
        ? `后台执行：${latestTool.title}`
        : "正在接收后台消息";
    this.host.backgroundTasks.upsert(
      conversationId,
      {
        id: "idle-stream",
        kind: "background_stream",
        title,
        command: null,
        status: "running",
        startedAt: buffer.startedAt,
        updatedAt: buffer.lastAt,
        completedAt: null,
        exitCode: null,
        signal: null,
        summary: toolList.length > 0 ? `${toolList.length} 个后台工具调用` : null,
        preview,
        notifyOnExit: false,
        canStop: false,
        terminalId: null,
        childConversationId: null,
      },
      "deferred",
    );
  }

  routeIdleChildSessionUpdate(
    agentId: string,
    parentConversationId: number,
    child: ChildSessionInfo,
    update: Record<string, unknown>,
  ): void {
    const key = `${agentId}:${child.childExternalId}`;
    let pending = this.idleChildConversations.get(key);
    if (!pending) {
      pending = (async () => {
        const parentMeta = await this.host.kernel.snapshotMeta(parentConversationId);
        const found = await this.host.kernel.findByExternalSession(agentId, child.childExternalId);
        if (found) {
          if (child.title && !found.title) {
            await this.host.kernel
              .updateMeta(found.conversationId, (draft) => {
                draft.title = child.title;
              })
              .catch(() => {});
          }
          return found.conversationId;
        }
        const created = await this.host.kernel.createConversation({
          agentId,
          externalSessionId: child.childExternalId,
          cwd: parentMeta?.cwd ?? null,
          title: child.title,
          origin: "subagent",
          parentConversationId,
          parentExternalSessionId: child.parentExternalId,
          approvalMode: parentMeta?.approvalMode ?? "ask",
        });
        return created.conversationId;
      })();
      this.idleChildConversations.set(key, pending);
      void pending.catch(() => {
        this.idleChildConversations.delete(key);
      });
    }

    void pending
      .then((childConvId) => {
        const handled = this.captureIdleUpdate(childConvId, update);
        if (!handled) return;
        const now = this.host.kernel.now();
        const taskId = `subagent:${child.childExternalId}`;
        this.idleChildParentTasks.set(childConvId, { parentConversationId, taskId });
        const existing = this.host.backgroundTasks.get(parentConversationId, taskId);
        const textHint = extractTextFromContent(update.content ?? update.text);
        this.host.backgroundTasks.upsert(parentConversationId, {
          id: taskId,
          kind: "subagent",
          title: child.title || existing?.title || `子会话 ${child.childExternalId.slice(0, 8)}`,
          command: null,
          status: "running",
          startedAt: existing?.startedAt ?? now,
          updatedAt: now,
          completedAt: null,
          exitCode: null,
          signal: null,
          summary: existing?.summary ?? "后台子会话输出中",
          preview: truncateTaskPreview(textHint || existing?.preview),
          notifyOnExit: existing?.notifyOnExit ?? false,
          canStop: false,
          terminalId: null,
          childConversationId: childConvId,
        });
      })
      .catch((err) => {
        console.error(
          `[RuntimeManager] Idle child session route failed for parent conv ${parentConversationId}:`,
          err,
        );
      });
  }

  routeActiveChildSessionUpdate(
    agentId: string,
    parentConversationId: number,
    subagents: Map<string, ActiveSubagentTurn>,
    child: ChildSessionInfo,
    params: Record<string, unknown>,
  ): void {
    const existing = subagents.get(child.childExternalId);
    if (existing) {
      if (existing.projector) {
        existing.projector.handleRawUpdate(params);
      } else {
        existing.pending.push(params);
      }
      return;
    }

    const slot: ActiveSubagentTurn = {
      childExternalId: child.childExternalId,
      conversationId: null,
      turnId: null,
      projector: null,
      pending: [params],
      ready: Promise.resolve(),
    };
    subagents.set(child.childExternalId, slot);

    slot.ready = (async () => {
      const parentMeta = await this.host.kernel.snapshotMeta(parentConversationId);
      const found = await this.host.kernel.findByExternalSession(agentId, child.childExternalId);
      let childConvId: number;
      if (found) {
        childConvId = found.conversationId;
        if (child.title && !found.title) {
          await this.host.kernel.updateMeta(childConvId, (draft) => {
            draft.title = child.title;
          });
        }
      } else {
        const created = await this.host.kernel.createConversation({
          agentId,
          externalSessionId: child.childExternalId,
          cwd: parentMeta?.cwd ?? null,
          title: child.title,
          origin: "subagent",
          parentConversationId,
          parentExternalSessionId: child.parentExternalId,
          approvalMode: parentMeta?.approvalMode ?? "ask",
        });
        childConvId = created.conversationId;
      }

      const begun = await this.host.kernel.beginTurn(childConvId, {
        text: "",
        displayText: "",
        blocks: [],
        omitUserEntry: true,
      });

      const childProjector = new TurnEventProjector({
        kernel: this.host.kernel,
        conversationId: childConvId,
        turnId: begun.turnId,
        onError: (err) => {
          console.error(
            `[RuntimeManager] Subagent projector error on conv ${childConvId}:`,
            err,
          );
        },
      });

      slot.conversationId = childConvId;
      slot.turnId = begun.turnId;
      slot.projector = childProjector;

      for (const buffered of slot.pending.splice(0)) {
        childProjector.handleRawUpdate(buffered);
      }
      await childProjector.flush().catch(() => {});
    })().catch((err) => {
      console.error(
        `[RuntimeManager] Failed to route subagent update (${child.childExternalId}):`,
        err,
      );
    });
  }

  private wasIdleMessageCompleted(conversationId: number, messageId: string): boolean {
    return this.completedIdleMessages.get(conversationId)?.has(messageId) ?? false;
  }

  private markIdleMessageCompleted(conversationId: number, messageId: string): void {
    let set = this.completedIdleMessages.get(conversationId);
    if (!set) {
      set = new Set();
      this.completedIdleMessages.set(conversationId, set);
    }
    set.add(messageId);
    if (set.size > MAX_COMPLETED_IDLE_MESSAGES) {
      const oldest = set.values().next().value;
      if (oldest) set.delete(oldest);
    }
  }
}
