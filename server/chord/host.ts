/**
 * AutumnFlow Chord Server Host & Remote Facets.
 *
 * Bridges:
 * - `AutumnFlowDurableKernel` (SQLite WAL documents & immutable entries)
 * - `RuntimeManager` (live `AcpClientEngine` runtimes, dialects, interactions)
 * into the 4 Chord remote contracts (`StudioCatalog`, `ConversationList`,
 * `ConversationView`, `AgentRuntime`) over a single `ChordHost`.
 *
 * Every Durable document change streams directly through `self.follow` using
 * Chord's native delta protocol to all connected browser / Electron windows.
 */
import {
  createHost,
  defineFacet,
  type FollowObserver,
  type Host,
  type HostError,
  type Link,
  type Self,
} from "@earendil-works/chord";
import { nodeCompression } from "@earendil-works/chord/compression";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { diffRevisions } from "@earendil-works/chord/delta";
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { Watchable } from "@earendil-works/chord/watch";
import type { Observation } from "@earendil-works/pi-durable";
import type { AcpElicitationResponse, AcpPermissionOutcome } from "@yitom/acp-client";
import { STUDIO_UI_TOOLS } from "../universal/studio-tools";
import { listStudioSkills } from "../universal/studio-skills";
import type {
  AgentPrefsState,
  BackgroundTasksState,
  CapabilitiesState,
  ConversationCatalogState,
  ConversationMetaState,
  InboxState,
  LiveTurnState,
  PendingInteractionsState,
  TranscriptEntryView,
  WorkspacesState,
} from "../../shared/durable-types";
import { toStrictJson } from "../../shared/durable-types";
import {
  AgentRuntime,
  ConversationList,
  ConversationView,
  StudioCatalog,
  StudioServer,
  type AgentRuntimeStatusDto,
  type ModelVariantGroupDto,
  type StudioPrincipal,
  type TranscriptWindowDto,
} from "../../shared/contracts";
import { readHistoryPage } from "../durable/kernel-analytics";
import { AutumnFlowDurableKernel, toTranscriptEntryView } from "../durable";
import { getStudioMcpHealthSnapshot, studioMcpHealth, RuntimeManager } from "../runtime";
import {
  appendLiveEntries,
  buildInitialTranscriptWindow,
  prependEarlierEntries,
} from "./transcript-window";

function followDurable<T extends JsonValue>(
  self: Self<StudioPrincipal>,
  subscribe: (
    observer: FollowObserver<Readonly<NoInfer<T>>>,
    ctx: Context,
  ) => Promise<Observation<Readonly<T>> | undefined>,
): Watchable<T> {
  return self.follow<T>(async (observer, ctx) => {
    const obs = await subscribe(observer as FollowObserver<Readonly<T>>, ctx);
    if (!obs) return undefined;
    return {
      value: obs.value as T,
      detach: () => obs.detach(),
    };
  });
}

function followPolledOrEvented<T extends JsonValue>(
  self: Self<StudioPrincipal>,
  readInitial: () => T,
  subscribe: (push: (next: T) => void) => () => void,
): Watchable<T> {
  return self.follow<T>(async (observer) => {
    let current = copyJson(readInitial()) as T;
    let active = true;
    const unsubscribe = subscribe((rawNext) => {
      if (!active) return;
      const next = copyJson(rawNext) as T;
      const ops = diffRevisions(current, next);
      if (ops.length === 0) return;
      current = next;
      observer.advance(
        { kind: "value", value: next, ops, retired: false },
        BACKGROUND_CONTEXT,
      );
    });
    return {
      value: current,
      detach: () => {
        active = false;
        unsubscribe();
      },
    };
  });
}

function createStudioFacet(kernel: AutumnFlowDurableKernel, runtimeManager: RuntimeManager) {
  return defineFacet<StudioPrincipal>((host) => {
    // ── 1. StudioCatalog ──
    host.serve(
      StudioCatalog,
      (_params, _principal, self) => {
        const agents = followPolledOrEvented<AgentRuntimeStatusDto[]>(
          self,
          () => runtimeManager.listRuntimes() as AgentRuntimeStatusDto[],
          (push) => runtimeManager.onRuntimeStatus(() => push(runtimeManager.listRuntimes() as AgentRuntimeStatusDto[])),
        );

        const capabilities = followDurable<CapabilitiesState>(self, (observer, ctx) =>
          kernel.observeCapabilities(observer, ctx),
        );

        const workspaces = followDurable<WorkspacesState>(self, (observer, ctx) =>
          kernel.observeWorkspaces(observer, ctx),
        );

        const agentPrefs = followDurable<AgentPrefsState>(self, (observer, ctx) =>
          kernel.observeAgentPrefs(observer, ctx),
        );

        const toolDescriptors = self.follow(async () => ({
          value: STUDIO_UI_TOOLS.map((t) => ({
            name: t.name,
            title: t.title,
            summary: t.summary,
          })),
          detach: () => {},
        }));

        const skillDescriptors = self.follow(async () => ({
          value: listStudioSkills().map((s) => ({
            name: s.name,
            title: s.title,
            description: s.description,
          })),
          detach: () => {},
        }));

        const mcpHealth = followPolledOrEvented(
          self,
          () => getStudioMcpHealthSnapshot(),
          (push) => {
            const unsubRuntime = runtimeManager.onRuntimeStatus(() => push(getStudioMcpHealthSnapshot()));
            const unsubHealth = studioMcpHealth.subscribe(() => push(getStudioMcpHealthSnapshot()));
            return () => {
              unsubRuntime();
              unsubHealth();
            };
          },
        );

        return {
          agents,
          capabilities,
          toolDescriptors,
          skillDescriptors,
          workspaces,
          agentPrefs,
          mcpHealth,

          upsertCustomAgent: async (record) => {
            return (await runtimeManager.upsertCustomAgent(record)) as AgentRuntimeStatusDto;
          },
          removeCustomAgent: async ({ agentId }) => {
            const removed = await runtimeManager.removeCustomAgent(agentId);
            return { removed };
          },
          setCapability: async ({ kind, name, enabled }) => {
            return kernel.setCapabilityEnabled(kind, name, enabled);
          },
          recordWorkspace: async ({ path, label }) => {
            return kernel.recordWorkspace(path, label ?? null);
          },
          saveAgentPref: async ({ agentId, configValues, modelVariant, modeId, approvalMode }) => {
            return kernel.saveAgentPref(agentId, {
              ...(configValues !== undefined ? { configValues } : {}),
              ...(modelVariant !== undefined ? { modelVariant } : {}),
              ...(modeId !== undefined ? { modeId } : {}),
              ...(approvalMode !== undefined ? { approvalMode } : {}),
            });
          },
          discoverLocalRuntimes: async () => {
            const snapshot = await runtimeManager.discoverLocalRuntimes();
            return toStrictJson(snapshot);
          },
          fetchOfficialRegistry: async () => {
            const result = await runtimeManager.fetchOfficialRegistry();
            return toStrictJson(result);
          },
        };
      },
      { linger: 10_000 },
    );

    // ── 2. ConversationList ──
    host.serve(
      ConversationList,
      (_params, _principal, self) => {
        const catalog = followDurable<ConversationCatalogState>(self, (observer, ctx) =>
          kernel.observeCatalog(observer, ctx),
        );

        const attachedConversationIds = followPolledOrEvented(
          self,
          () => runtimeManager.listAttachedConversationIds(),
          (push) => runtimeManager.onAttachedSessionsChange((next) => push(next)),
        );

        return {
          catalog,
          attachedConversationIds,
          create: async (args) => {
            return runtimeManager.createConversation({
              agentId: args.agentId,
              cwd: args.cwd ?? null,
              additionalDirectories: args.additionalDirectories,
              mcpServers: args.mcpServers,
              title: args.title ?? null,
              codeMode: args.codeMode,
              approvalMode: args.approvalMode,
              modeId: args.modeId ?? null,
              configValues: args.configValues,
              modelVariant: args.modelVariant,
              openImmediately: args.openImmediately,
            });
          },
          delete: async ({ conversationId, deleteRemote }) => {
            await runtimeManager.deleteConversation(conversationId, Boolean(deleteRemote));
            return { deleted: true };
          },
          rename: async ({ conversationId, title }) => {
            await kernel.updateMeta(conversationId, (draft) => {
              draft.title = title.trim() || null;
            });
            return { ok: true };
          },
          importRemote: async ({ agentId, externalSessionId, cwd, title }) => {
            return runtimeManager.importRemoteSession(agentId, externalSessionId, {
              cwd: cwd ?? null,
              title: title ?? null,
            });
          },
          listRemote: async ({ agentId, cwd, cursor }) => {
            const page = await runtimeManager.listRemoteSessions(agentId, {
              cwd: cwd ?? undefined,
              cursor: cursor ?? undefined,
            });
            return toStrictJson(page);
          },
        };
      },
      { linger: 10_000 },
    );

    // ── 3. ConversationView ──
    host.serve(
      ConversationView,
      ({ conversationId }, _principal, self) => {
        const meta = followDurable<ConversationMetaState>(self, (observer, ctx) =>
          kernel.observeMeta(conversationId, observer, ctx),
        );
        const live = followDurable<LiveTurnState>(self, (observer, ctx) =>
          kernel.observeLive(conversationId, observer, ctx),
        );
        const inbox = followDurable<InboxState>(self, (observer, ctx) =>
          kernel.observeInbox(conversationId, observer, ctx),
        );
        const interactions = followDurable<PendingInteractionsState>(self, (observer, ctx) =>
          kernel.observeInteractions(conversationId, observer, ctx),
        );

        // Live sliding transcript window (fork-aware + byte-budgeted + synchronous incremental commit appends).
        let windowLimit = 60;
        let pendingReads = 0;
        let currentWindow: TranscriptWindowDto = {
          entries: [],
          hasEarlier: false,
          oldestEntryId: null,
        };
        let entryBytes = new Map<number, number>();
        let totalWindowBytes = 0;
        let transcriptObserver: FollowObserver<unknown> | null = null;

        const publishWindow = (next: TranscriptWindowDto) => {
          const ops = diffRevisions(currentWindow, next);
          if (ops.length === 0) return;
          currentWindow = next;
          transcriptObserver?.advance(
            { kind: "value", value: next, ops, retired: false },
            BACKGROUND_CONTEXT,
          );
        };

        const transcript = self.follow<TranscriptWindowDto>(async (observer, ctx) => {
          transcriptObserver = observer;
          const initial = await kernel.readEntriesWindow(
            conversationId,
            { limit: windowLimit },
            ctx,
          );
          const built = buildInitialTranscriptWindow(initial.entries, initial.hasEarlier);
          currentWindow = built.window;
          entryBytes = built.entryBytes;
          totalWindowBytes = built.totalBytes;

          const commitObs = kernel.observeCommits({
            advance: (pub) => {
              const appended: TranscriptEntryView[] = [];
              for (const change of pub.changes) {
                if (
                  change.type === "entry" &&
                  Number(change.value.conversationId) === conversationId
                ) {
                  const view = toTranscriptEntryView(change.value);
                  if (view) appended.push(view);
                }
              }
              if (appended.length === 0) return;
              const next = appendLiveEntries(
                {
                  entries: currentWindow.entries,
                  entryBytes,
                  totalBytes: totalWindowBytes,
                  hasEarlier: currentWindow.hasEarlier,
                },
                appended,
                { windowLimit, pendingReads: pendingReads > 0 },
              );
              if (!next.changed) return;
              entryBytes = next.entryBytes;
              totalWindowBytes = next.totalBytes;
              publishWindow({
                entries: next.entries,
                hasEarlier: next.hasEarlier,
                oldestEntryId: next.entries.length > 0 ? next.entries[0].id : null,
              });
            },
            end: () => {},
          });

          return {
            value: currentWindow,
            detach: () => {
              transcriptObserver = null;
              commitObs.detach();
            },
          };
        });

        const modelVariants = self.derive([meta], ([metaVal]): ModelVariantGroupDto => {
          const m = metaVal as ConversationMetaState;
          if (!m?.agentId || !runtimeManager.hasRuntime(m.agentId)) {
            return {
              supported: false,
              configId: null,
              currentRawValue: null,
              currentFamily: null,
              currentEffort: null,
              families: [],
            };
          }
          return runtimeManager.getRuntime(m.agentId).computeModelVariants(m.configOptions);
        });

        const backgroundTasks = followPolledOrEvented<BackgroundTasksState>(
          self,
          () => runtimeManager.getBackgroundTasks(conversationId),
          (push) =>
            runtimeManager.onBackgroundTasks((changedConvId, nextState) => {
              if (changedConvId === conversationId) {
                push(nextState);
              }
            }),
        );

        return {
          meta,
          live,
          inbox,
          interactions,
          transcript,
          modelVariants,
          backgroundTasks,

          ensureOpen: async () => runtimeManager.ensureSessionOpen(conversationId),

          send: async (args) => {
            const res = await runtimeManager.sendMessage(conversationId, {
              requestId: args.requestId,
              text: args.text,
              displayText: args.displayText,
              blocks: args.blocks,
              images: args.images,
              delivery: args.delivery,
            });
            if (res.outcome === "started") {
              return {
                outcome: "started" as const,
                turnId: res.turnId,
                userEntryId: res.userEntryId,
                duplicate: res.duplicate,
              };
            }
            if (res.outcome === "queued") {
              return {
                outcome: "queued" as const,
                submissionId: res.submissionId,
                duplicate: res.duplicate,
              };
            }
            return {
              outcome: "steered" as const,
              turnId: res.turnId,
            };
          },

          cancel: async () => {
            await runtimeManager.cancelTurn(conversationId);
            return { ok: true };
          },

          withdrawQueued: async ({ submissionId }) => {
            const removed = await kernel.withdrawSubmission(conversationId, submissionId);
            return { removed };
          },

          prioritizeQueued: async ({ submissionId }) => {
            const moved = await kernel.prioritizeSubmission(conversationId, submissionId);
            return { moved };
          },

          steerQueued: async ({ submissionId }) => {
            const steered = await runtimeManager.steerQueuedSubmission(conversationId, submissionId);
            return { steered };
          },

          changeQueue: async (args) => ({ changed: await runtimeManager.changeQueue(conversationId, args) }),
          clearInbox: async () => {
            const removed = await kernel.clearInbox(conversationId);
            return { removed };
          },

          // Independent reads never replace the shared live subscription or disturb other windows.
          readHistory: async ({ entryId, direction }) => {
            const { nearest, hasEarlier } = await readHistoryPage(kernel.session, conversationId, entryId, direction);
            const { window } = buildInitialTranscriptWindow(nearest.reverse(), hasEarlier);
            const entries = window.entries.sort((a, b) => a.id - b.id);
            const oldestEntryId = entries[0]?.id ?? null;
            return {
              entries, oldestEntryId,
              hasEarlier: hasEarlier || (oldestEntryId !== null && nearest.some((e) => e.id < oldestEntryId)),
            };
          },
          loadEarlier: async ({ limit }) => {
            const step = Math.max(1, Math.min(limit ?? 60, 200));
            const cursor = currentWindow.oldestEntryId;
            if (!currentWindow.hasEarlier || cursor === null) return { loaded: 0, hasEarlier: false };
            // Page by entry ID. The kernel's read limit applies to a page, not the
            // entire conversation. Keep appends that arrived during the read.
            pendingReads++;
            const page = await kernel.readEntriesWindow(conversationId, {
              beforeEntryId: cursor,
              limit: step,
            }).finally(() => { pendingReads--; });
            // Another reader may already have extended the shared window.
            if (currentWindow.oldestEntryId !== cursor) {
              return { loaded: 0, hasEarlier: currentWindow.hasEarlier };
            }
            const next = prependEarlierEntries(
              {
                entries: currentWindow.entries,
                entryBytes,
                totalBytes: totalWindowBytes,
              },
              page.entries,
              page.hasEarlier,
            );
            entryBytes = next.entryBytes;
            totalWindowBytes = next.totalBytes;
            windowLimit = Math.max(windowLimit, next.entries.length);
            if (next.loaded > 0 || next.hasEarlier !== currentWindow.hasEarlier) {
              publishWindow({
                entries: next.entries,
                hasEarlier: next.hasEarlier,
                oldestEntryId: next.entries[0]?.id ?? null,
              });
            }
            return { loaded: next.loaded, hasEarlier: next.hasEarlier };
          },

          fork: async (args) => {
            return runtimeManager.forkConversation(conversationId, {
              atEntryId: args.atEntryId,
              upToMessageId: args.upToMessageId,
              lastTurnId: args.lastTurnId,
              beforeTurnId: args.beforeTurnId,
              cwd: args.cwd ?? null,
              title: args.title ?? null,
            });
          },

          rewind: async (args) => {
            return runtimeManager.rewindConversation(conversationId, {
              targetEntryId: args.targetEntryId,
              numTurns: args.numTurns,
              userMessageId: args.userMessageId,
              checkpointId: args.checkpointId,
              beforeTurnId: args.beforeTurnId,
              dryRun: args.dryRun,
            });
          },

          compact: async (args) => {
            return runtimeManager.compactConversation(conversationId, {
              instructions: args.instructions,
            });
          },

          setMode: async ({ modeId }) => {
            await runtimeManager.setConversationMode(conversationId, modeId);
            return { ok: true };
          },

          setApprovalMode: async ({ approvalMode }) => {
            await runtimeManager.setConversationApprovalMode(conversationId, approvalMode);
            return { ok: true };
          },

          dismissPlanProposed: async () => {
            await runtimeManager.dismissConversationPlanProposed(conversationId);
            return { ok: true };
          },

          setConfigOption: async ({ configId, value }) => {
            await runtimeManager.setConversationConfigOption(conversationId, configId, value);
            return { ok: true };
          },

          setModelVariant: async ({ family, effort }) => {
            await runtimeManager.setConversationModelVariant(
              conversationId,
              family,
              effort ?? null,
            );
            return { ok: true };
          },

          setTrustedMcpTools: async ({ rules }) => {
            await runtimeManager.setConversationTrustedMcpTools(conversationId, rules);
            return { ok: true };
          },

          respondPermission: async ({ permissionId, outcome }) => {
            const resolved = await runtimeManager.respondPermission(
              conversationId,
              permissionId,
              outcome as AcpPermissionOutcome,
            );
            return { resolved };
          },

          respondElicitation: async ({ elicitationId, response }) => {
            const resolved = await runtimeManager.respondElicitation(
              conversationId,
              elicitationId,
              response as AcpElicitationResponse,
            );
            return { resolved };
          },

          readToolOutput: async ({ path, offset, limit }) => {
            return runtimeManager.readToolOutput(path, offset ?? 0, limit ?? 64 * 1024);
          },

          terminalDisplayOutput: async ({ terminalId }) => {
            const m = await kernel.snapshotMeta(conversationId);
            if (!m || !m.externalSessionId) {
              throw new Error("Session is not open for terminal inspection");
            }
            const out = runtimeManager.terminalDisplayOutput(
              m.agentId,
              m.externalSessionId,
              terminalId,
            );
            return toStrictJson(out);
          },

          setBackgroundTaskNotify: async ({ taskId, notifyOnExit }) => {
            const ok = runtimeManager.setBackgroundTaskNotify(
              conversationId,
              taskId,
              notifyOnExit,
            );
            return { ok };
          },

          stopBackgroundTask: async ({ taskId }) => {
            const stopped = runtimeManager.stopBackgroundTask(conversationId, taskId);
            return { stopped };
          },

          dismissBackgroundTask: async ({ taskId }) => {
            const removed = runtimeManager.dismissBackgroundTask(conversationId, taskId);
            return { removed };
          },
        };
      },
      { linger: 5_000 },
    );

    // ── 4. AgentRuntime ──
    host.serve(
      AgentRuntime,
      ({ agentId }, _principal, self) => {
        const status = followPolledOrEvented<AgentRuntimeStatusDto>(
          self,
          () => runtimeManager.getRuntime(agentId).status() as AgentRuntimeStatusDto,
          (push) =>
            runtimeManager.onRuntimeStatus((changedId, nextStatus) => {
              if (changedId === agentId) {
                push(nextStatus as AgentRuntimeStatusDto);
              }
            }),
        );

        return {
          status,
          connect: async ({ cwd }) => {
            const next = await runtimeManager.getRuntime(agentId).connect(cwd ?? null);
            return next as AgentRuntimeStatusDto;
          },
          disconnect: async () => {
            await runtimeManager.getRuntime(agentId).disconnect("Disconnected by user");
            return { ok: true };
          },
          refreshQuota: async ({ sessionId, force }) => {
            const q = await runtimeManager
              .getRuntime(agentId)
              .refreshQuota(sessionId ?? undefined, Boolean(force));
            return toStrictJson(q);
          },
          authenticate: async ({ methodId }) => {
            const res = await runtimeManager.getRuntime(agentId).authenticate(methodId);
            if (res.ok) {
              return { ok: true, terminal: res.terminal ?? null, error: null };
            }
            return { ok: false, terminal: null, error: res.error };
          },
          finishTerminalAuth: async ({ ptyId }) => {
            const next = await runtimeManager.getRuntime(agentId).finishTerminalAuth(ptyId);
            return next as AgentRuntimeStatusDto;
          },
          cancelTerminalAuth: async ({ ptyId }) => {
            runtimeManager.getRuntime(agentId).cancelTerminalAuth(ptyId);
            return { ok: true };
          },
          logout: async () => {
            await runtimeManager.getRuntime(agentId).logout();
            return { ok: true };
          },
          requestAgent: async ({ method, params }) => {
            const result = await runtimeManager.getRuntime(agentId).requestAgent(method, params);
            return toStrictJson(result);
          },
        };
      },
      { linger: 10_000 },
    );
  });
}

export interface StudioChordHostOptions {
  kernel: AutumnFlowDurableKernel;
  runtimeManager: RuntimeManager;
  onError?: (error: HostError) => void;
}

export class StudioChordHost {
  readonly host: Host<StudioPrincipal>;
  private closed = false;

  private constructor(host: Host<StudioPrincipal>) {
    this.host = host;
  }

  static async start(options: StudioChordHostOptions): Promise<StudioChordHost> {
    const host = createHost<StudioPrincipal>({
      address: StudioServer({}),
      principal: { kind: "server" },
      compression: nodeCompression,
      onError: (err) => {
        if (options.onError) {
          options.onError(err);
        } else {
          console.error("[ChordHost] background error:", err);
        }
      },
    });

    const facet = createStudioFacet(options.kernel, options.runtimeManager);
    const report = await host.load([{ name: "autumnflow", facet }], BACKGROUND_CONTEXT);
    if (report.failed.length > 0) {
      const reasons = report.failed
        .map((f) => `${f.plugin}: ${f.error instanceof Error ? f.error.message : String(f.error)}`)
        .join("; ");
      await host.close(BACKGROUND_CONTEXT).catch(() => {});
      throw new Error(`Chord host failed to load facets: ${reasons}`);
    }
    return new StudioChordHost(host);
  }

  acceptLink(link: Link): void {
    if (this.closed) return;
    this.host.accept(link, { principal: { kind: "client" } }, BACKGROUND_CONTEXT);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.host.close(BACKGROUND_CONTEXT);
  }
}
