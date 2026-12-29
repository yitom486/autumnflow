import React, { useEffect, useMemo, useRef, useState } from "react";
import { ComposerPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import {
  Brain,
  Command,
  Cpu,
  ImagePlus,
  AtSign,
  LayoutGrid,
  Paperclip,
  Send,
  Settings2,
  ShieldCheck,
  Square,
  Trash2,
  X,
  ChevronDown,
  ArrowUp,
  Laptop,
  FolderOpen,
  FileDiff,
  Terminal,
  ExternalLink,
  Folder,
  Clock,
  Check,
  FileText,
  Zap,
  SlidersHorizontal,
} from "lucide-react";
import { MessageFileLink, MessageWorkspace } from "./MessageFiles";
import { PromptQueue } from "./PromptQueue";
import { Button } from "@/components/ui/button";
import { configCurrentValue, findConfigOption, extractModelThinking, searchWorkspaceFiles, readWorkspaceFile, type Attachment, type ConfigOptionLike, type ModelCatalogEntry, type WorkspaceFileEntry } from "@/lib/universal-api";
import type { ModelVariantGroupDto } from "../../../shared/contracts";
import { matchMentionToken, applyMentionInsert, buildMentionAttachment, formatFileSize } from "@/lib/mention";
import { ACP_PATH_MIME, decodeDragRefs, getActiveDragRefs, relativeToWorkspace, classifyOutsideFile, collectFolderFiles, stripMentionText, FOLDER_FILE_CAP, OUTSIDE_FILE_MAX, type DragRef } from "@/lib/composer-drop";
import { fsList } from "@/lib/fs-api";
import { matchSlashToken, replaceSlashToken, mergeCommands, filterCommands, type SlashCommand } from "@/lib/slash-commands";
import { TerminalContextChip } from "./TerminalContextChip";
import { terminalContext } from "../../../shared/terminal-context";
import { ACP_INSERT_SNIPPET_EVENT, ACP_COMPOSER_DROP_EVENT, formatSnippetPrompt, type CodeSnippetPayload, type ComposerDropPayload } from "@/lib/composer-bridge";
import { useWorkbenchStore } from "@/stores/useWorkbenchStore";
import { activeKey, getWorkspaceEnv, sessionOf, useActiveSession, useStudioStore, type QueuedPrompt, type SessionKey } from "@/stores/useStudioStore";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Electron 的 File 附带真实路径；拖入目录时还带 isDirectory。 */
type DroppedFile = File & { path?: string; isDirectory?: boolean };

/**
 * 输入法组词中的按键。
 *
 * 有些输入法（Windows 上的微信 / 搜狗等）在 compositionend 之后才发 Enter 的
 * keydown：此时 isComposing 已经是 false，只剩 keyCode 229 这个痕迹。只判
 * isComposing 的话，回车确认候选词会被当成"发送"，中文根本打不进去。
 */
function isCompositionKey(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

export interface AcpComposerProps {
  onSendAttachmentOnly: () => void;
  onClear: () => void;
  isStreaming: boolean;
  /** Agent-advertised commands (ACP available_commands_update); local built-ins are merged in here. */
  commands: SlashCommand[];
  supportImage: boolean;
  attachments: Attachment[];
  setAttachments: (a: Attachment[]) => void;
  agentTitle: string;
  configOptions?: ConfigOptionLike[] | null;
  onSetConfig?: (configId: string, value: unknown) => void;
  /** Session permission/execution modes (`session/set_mode`, e.g. Codex `read-only`/`auto`/`full-access`, Claude `bypassPermissions`). */
  modes?: {
    currentModeId?: string;
    availableModes?: Array<{ id: string; name?: string; description?: string }>;
  } | null;
  onSetMode?: (modeId: string) => void;
  /** 宿主侧审批策略（全自动 / 只读自动 / 人工审批），透传并协同 provider mode。 */
  approvalMode?: "auto_all" | "auto_readonly" | "ask";
  onSetApprovalMode?: (mode: "auto_all" | "auto_readonly" | "ask") => void;
  /** 运行时审批裁决归属（`host` 表示即便切了 auto 档，运行时仍可能向宿主请求审批）。 */
  approvalEnforcement?: "provider" | "host";
  onBrowseModels?: () => void;
  hasModelCatalog?: boolean;
  connected?: boolean;
  fallbackModels?: ModelCatalogEntry[] | null;
  fallbackCurrentModel?: string;
  /** Saved per-agent default model / effort label shown on blank drafts before session open. */
  savedModelLabel?: string | null;
  onFallbackModel?: (modelId: string) => void;
  onEnsureSession?: () => void;
  /** session/new 在途：模型区显示加载态而非“点击加载”。 */
  sessionLoading?: boolean;
  /** 中断当前生成（插队发送用；需等待其落定再发送）。 */
  onStop?: () => Promise<void>;
  /** Prompts typed while the agent was working; shown so they can be withdrawn. */
  queuedPrompts?: QueuedPrompt[];
  queuePaused?: boolean;
  queueBusy?: boolean;
  onChangeQueue?: (change: {
    action: "pause" | "resume" | "move" | "edit" | "interrupt" | "clear";
    submissionId?: number;
    position?: number;
    text?: string;
    previous?: string;
  }) => Promise<boolean>;
  onInterrupt?: (text: string) => Promise<void>;
  /** Withdraw a queued prompt before it is sent. */
  onWithdraw?: (id: string) => void;
  /** Move a queued prompt to the front of the queue (index 0). */
  onPrioritizeQueued?: (id: string) => void;
  /** Inject a queued prompt directly into the active turn (native steer). */
  onSteerQueued?: (id: string) => void;
  /** Queue a prompt typed while the agent is working. */
  onQueue?: (text: string) => void;
  /**
   * 把输入框里的内容交给应用：忙就排队，不忙就发。
   *
   * 不走 assistant-ui 的 composer.send()——它在运行时就绪前是个空操作（刷新页面
   * 后恢复会话的那段时间里按 Enter，消息会静默留在输入框里发不出去）。
   */
  onSubmitPrompt?: (text: string) => void;
  /** Grouped model family + reasoning effort variants derived by Chord AgentRuntime. */
  modelVariants?: ModelVariantGroupDto | null;
  onSelectModelVariant?: (family: string, effort?: string | null) => void;
  /** True when the active runtime supports native mid-turn steer injection. */
  supportsSteeringInject?: boolean;
  /** Interrupt the running turn and send this prompt right away (or native mid-turn steer). */
  onSteer?: (text: string) => Promise<void>;
  currentWorkspace?: string | null;
  recentWorkspaces?: Array<{ path: string; name: string; lastOpened: number }>;
  onSelectWorkspace?: (path: string, name?: string) => void;
  onOpenChanges?: () => void;
  onToggleTerminal?: () => void;
}

const TEXTISH = /^(text\/|application\/(json|javascript|typescript|xml|x-www-form-urlencoded)|.*\+(json|xml)$)/;

function readFile(file: File, supportImage: boolean): Promise<{ text?: string; dataUrl?: string }> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error("读取文件失败"));
    if (file.type.startsWith("image/") && supportImage) {
      r.onload = () => resolve({ dataUrl: String(r.result || "") });
      r.readAsDataURL(file);
    } else if (TEXTISH.test(file.type) || file.type === "") {
      r.onload = () => resolve({ text: String(r.result || "") });
      r.readAsText(file);
    } else if (file.size < 512 * 1024) {
      r.onload = () => resolve({ text: String(r.result || "") });
      r.readAsText(file);
    } else {
      r.onload = () => resolve({ dataUrl: String(r.result || "") });
      r.readAsDataURL(file);
    }
  });
}

function curVal(opt: ConfigOptionLike): string {
  return configCurrentValue(opt);
}

function pickRole(options: ConfigOptionLike[] | null | undefined, role: "model" | "thinking" | "permission"): ConfigOptionLike | undefined {
  return findConfigOption(options, role);
}

/**
 * 大图发送前客户端压缩：最长边 >1600px 时等比缩放 (canvas)，jpeg/webp
 * 质量 0.85。失败时抛给调用方 fallback 原图 (best-effort，不阻断发送)。
 */
async function downscaleImage(dataUrl: string, mimeType: string): Promise<string> {
  const MAX_DIM = 1600;
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  if (bitmap.width <= MAX_DIM && bitmap.height <= MAX_DIM) {
    bitmap.close();
    return dataUrl;
  }
  const scale = MAX_DIM / Math.max(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    bitmap.close();
    return dataUrl;
  }
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const quality = mimeType === "image/jpeg" || mimeType === "image/webp" ? 0.85 : undefined;
  return canvas.toDataURL(mimeType, quality);
}

export const AcpComposer: React.FC<AcpComposerProps> = (p) => {
  const aui = useAui();
  // 输入框的文本以 store 里的草稿为准（按会话存）：显示、发送、命令/引用插入都读它。
  // 这样没有"把文本写回输入框"的时序问题，也不会打断输入法组词。
  // 草稿是当前会话自己的：切走再切回来还在。
  const viewKey = useStudioStore(activeKey);
  const composerText = useActiveSession((b) => b.draft);
  const setComposerText = (text: string, key?: SessionKey) =>
    useStudioStore.getState().setDraft(text, key);
  const attachmentsRef = useRef(p.attachments);
  attachmentsRef.current = p.attachments;
  const setAttachmentsPropRef = useRef(p.setAttachments);
  setAttachmentsPropRef.current = p.setAttachments;
  const appendAttachmentsForKey = (targetKey: SessionKey, extra: Attachment[]) => {
    if (extra.length === 0) return;
    const store = useStudioStore.getState();
    if (activeKey(store) === targetKey) {
      setAttachmentsPropRef.current([...attachmentsRef.current, ...extra]);
    } else {
      const prev = sessionOf(store, targetKey).attachments;
      store.setAttachments([...prev, ...extra], targetKey);
    }
  };
  const updateDraftForKey = (targetKey: SessionKey, updater: (cur: string) => string) => {
    const store = useStudioStore.getState();
    const cur = sessionOf(store, targetKey).draft;
    store.setDraft(updater(cur), targetKey);
  };
  const canCancel = useAuiState((s) => s.composer.canCancel);
  const fileRef = useRef<HTMLInputElement>(null);
  const [slashOpen, setSlashOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    const h = (e: MouseEvent) => moreRef.current && !moreRef.current.contains(e.target as Node) && setMoreOpen(false);
    const k = (e: KeyboardEvent) => e.key === "Escape" && setMoreOpen(false);
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [moreOpen]);
  const [slashIdx, setSlashIdx] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  // @-mention workspace files (gateway search, debounced)
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [mentionItems, setMentionItems] = useState<WorkspaceFileEntry[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionTruncated, setMentionTruncated] = useState(false);
  const mentionReqRef = useRef(0);
  const [localMenuOpen, setLocalMenuOpen] = useState(false);
  const localMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!localMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (localMenuRef.current && !localMenuRef.current.contains(e.target as Node)) {
        setLocalMenuOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setLocalMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [localMenuOpen]);

  // Dismiss transient popovers and alerts when switching conversations so menus
  // never remain open pointing at the departing session's workspace/controls.
  useEffect(() => {
    setMoreOpen(false);
    setLocalMenuOpen(false);
    setSlashOpen(false);
    setMentionOpen(false);
    setNotice(null);
  }, [viewKey]);

  const handleOpenFolder = () => {
    setLocalMenuOpen(false);
    useWorkbenchStore.getState().openWorkspacePicker();
  };

  const handleRevealInExplorer = async () => {
    setLocalMenuOpen(false);
    if (p.currentWorkspace && window.autumnflow?.openPath) {
      await window.autumnflow.openPath(p.currentWorkspace);
    }
  };

  const token = matchSlashToken(composerText);
  const allCommands = useMemo(() => mergeCommands(p.commands), [p.commands]);
  const filtered = filterCommands(allCommands, token);
  // Open whenever a `/` token is typed — even with no agent commands (empty-state hint)
  // and while streaming (browse only; Enter fills in, never sends).
  const showSlash = !!token;
  // Argument hint for an already-inserted command: "/name " or "/name partial-arg".
  const activeHint = (() => {
    const m = composerText.match(/^\s*\/(\S+)\s([\s\S]*)$/);
    if (!m) return null;
    const c = allCommands.find((x) => x.name === m[1]);
    return c?.hint && !m[2].trim() ? c : null;
  })();

  useEffect(() => {
    setSlashIdx(0);
    setSlashOpen(showSlash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, allCommands.length]);

  const applyCommand = (name: string) => {
    setComposerText(replaceSlashToken(composerText, name));
    setSlashOpen(false);
  };

  const mentionToken = matchMentionToken(composerText);
  const mentionQuery = mentionToken ? mentionToken.slice(1) : null;

  // Debounced gateway file search for the trailing @-token.
  useEffect(() => {
    setMentionIdx(0);
    if (!mentionToken || p.isStreaming) {
      setMentionOpen(false);
      setMentionItems([]);
      return;
    }
    setMentionOpen(true);
    const cwd = p.currentWorkspace;
    if (!cwd) {
      setMentionItems([]);
      return;
    }
    setMentionLoading(true);
    const myReq = ++mentionReqRef.current;
    const t = setTimeout(() => {
      searchWorkspaceFiles(cwd, mentionQuery || "", 8)
        .then((res) => {
          if (mentionReqRef.current !== myReq) return;
          setMentionItems(res.files);
          setMentionTruncated(res.truncated);
        })
        .catch((err) => {
          if (mentionReqRef.current !== myReq) return;
          console.debug("[AcpComposer] @ 文件搜索失败 (已忽略):", err);
          setMentionItems([]);
        })
        .finally(() => {
          if (mentionReqRef.current === myReq) setMentionLoading(false);
        });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionToken, p.currentWorkspace, p.isStreaming]);

  const applyMention = async (filePath: string) => {
    const cwd = p.currentWorkspace;
    if (!cwd) return;
    const targetKey = activeKey(useStudioStore.getState());
    setMentionOpen(false);
    try {
      const f = await readWorkspaceFile(cwd, filePath);
      appendAttachmentsForKey(targetKey, [{ ...buildMentionAttachment(f), mention: { path: filePath, kind: "file" } }]);
      updateDraftForKey(targetKey, (cur) => applyMentionInsert(cur, filePath));
    } catch (err: unknown) {
      alert(`引用 ${filePath} 失败: ${errorMessage(err)}`);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setComposerText(e.target.value);
  };
  const clearDraft = () => setComposerText("");

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // 发送一律交给应用（应用自己决定排队还是发送）。
    //
    // 不能用 assistant-ui 的 composer.send()：它在运行时就绪前是个空操作——刷新
    // 页面后恢复会话的那段时间里按 Enter，消息会静默留在输入框里发不出去；生成
    // 中同理（canSend 为 false）。用户看到的就是"按了回车没反应"。
    if (e.key === "Enter" && !e.shiftKey && !isCompositionKey(e.nativeEvent)) {
      const text = composerText.trim();
      if (!text) {
        if (p.attachments.length) {
          e.preventDefault();
          p.onSendAttachmentOnly();
        }
        return;
      }
      e.preventDefault();
      clearDraft();
      if (p.onSubmitPrompt) p.onSubmitPrompt(text);
      else if (p.isStreaming) p.onQueue?.(text);
      return;
    }
    if (slashOpen && filtered.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIdx((i) => (i + 1) % filtered.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIdx((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        applyCommand(filtered[slashIdx].name);
        return;
      }
      if (e.key === "Enter" && !e.shiftKey && !isCompositionKey(e.nativeEvent)) {
        const sel = filtered[slashIdx];
        if (token !== `/${sel.name}` || p.isStreaming) {
          // Fill in the command instead of sending (always while streaming).
          e.preventDefault();
          applyCommand(sel.name);
          return;
        }
      }
      if (e.key === "Escape") {
        setSlashOpen(false);
        return;
      }
    }
    if (slashOpen && e.key === "Escape") {
      setSlashOpen(false);
      return;
    }
    if (slashOpen && p.isStreaming && e.key === "Enter" && !e.shiftKey) {
      // Browsing the (empty) menu while streaming must never send.
      e.preventDefault();
      return;
    }
    if (mentionOpen && mentionItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setMentionIdx((i) => (i + 1) % mentionItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setMentionIdx((i) => (i - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      // Tab 选中文件 (Enter 始终发送，与 primitive 发送不冲突)。
      if (e.key === "Tab") {
        e.preventDefault();
        void applyMention(mentionItems[mentionIdx].path);
        return;
      }
      if (e.key === "Escape") {
        setMentionOpen(false);
        return;
      }
    }
  };

  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const handleFiles = async (files: FileList | File[] | null, explicitKey?: SessionKey) => {
    if (!files || files.length === 0) return;
    const targetKey = explicitKey ?? activeKey(useStudioStore.getState());
    const added: Attachment[] = [];
    const rejectedImages: string[] = [];
    const tooBig: string[] = [];
    for (const file of Array.from(files)) {
      const kind = classifyOutsideFile(file, p.supportImage);
      if (kind === "reject-image") { rejectedImages.push(file.name || "图片"); continue; }
      if (kind === "reject-size") { tooBig.push(file.name); continue; }
      try {
        const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        if (kind === "image") {
          const { dataUrl } = await readFile(file, true);
          if (!dataUrl) continue;
          let payload = dataUrl.split(",")[1] || "";
          let size = file.size;
          const preview: string | undefined = URL.createObjectURL(file);
          try {
            const small = await downscaleImage(dataUrl, file.type);
            payload = small.split(",")[1] || payload;
            size = Math.round((payload.length * 3) / 4);
          } catch (err) {
            console.debug("[AcpComposer] 图片压缩失败，已回退原图 (已忽略):", err);
          }
          added.push({ id, name: file.name, mimeType: file.type, size, preview, block: { type: "image", data: payload, mimeType: file.type || "image/png", name: file.name || null } });
        } else if (kind === "text") {
          const { text } = await readFile(file, false);
          added.push({ id, name: file.name, mimeType: file.type || "text/plain", size: file.size, block: { type: "resource", uri: `file:///${file.name}`, mimeType: file.type || "text/plain", text: text ?? "", blob: null } });
        } else {
          added.push({ id, name: file.name, mimeType: file.type || "application/octet-stream", size: file.size, block: { type: "resource_link", name: file.name || null, uri: `file:///${file.name}`, mimeType: file.type || null } });
        }
      } catch (err: unknown) {
        alert(`附件 ${file.name} 读取失败: ${errorMessage(err)}`);
      }
    }
    appendAttachmentsForKey(targetKey, added);
    if (fileRef.current) fileRef.current.value = "";
    const msgs: string[] = [];
    if (rejectedImages.length) msgs.push(`${p.agentTitle || "当前智能体"} 不支持图片输入（未声明 image 能力），已忽略：${rejectedImages.join("、")}。可换用支持图片的智能体，或把图片保存到工作区后用 @ 引用路径。`);
    if (tooBig.length) msgs.push(`超过 ${OUTSIDE_FILE_MAX / 1024 / 1024}MB 的文件未添加：${tooBig.join("、")}`);
    if (msgs.length && activeKey(useStudioStore.getState()) === targetKey) setNotice(msgs.join(" "));
  };

  /** 工作区内的文件 / 文件夹 → @ 引用（文件夹最多展开 FOLDER_FILE_CAP 个文件）。 */
  const addRefs = async (refs: DragRef[], explicitKey?: SessionKey) => {
    const cwd = p.currentWorkspace;
    if (!cwd || refs.length === 0) return;
    const targetKey = explicitKey ?? activeKey(useStudioStore.getState());
    const added: Attachment[] = [];
    const labels: string[] = [];
    const notes: string[] = [];
    const curAttachments =
      activeKey(useStudioStore.getState()) === targetKey
        ? attachmentsRef.current
        : sessionOf(useStudioStore.getState(), targetKey).attachments;
    const have = new Set(curAttachments.map((a) => a.mention?.path).filter(Boolean));

    for (const r of refs) {
      // 保证用户拖入的 @引用 文本一定被记录进输入框
      const label = r.kind === "dir" ? `${r.path.replace(/\/$/, "")}/` : r.path;
      labels.push(label);

      try {
        if (r.kind === "dir") {
          let files: string[] = [];
          try {
            const res = await collectFolderFiles(r.path, (d) =>
              fsList(cwd, d, { hideIgnored: true }).then((x) => x.entries),
            );
            files = res.files;
            if (res.truncated) notes.push(`文件夹 ${r.path || "."} 只引用了前 ${FOLDER_FILE_CAP} 个文件`);
          } catch (e: unknown) {
            notes.push(`遍历文件夹 ${r.path} 失败：${errorMessage(e)}`);
          }
          for (const fp of files) {
            if (have.has(fp)) continue;
            try {
              const f = await readWorkspaceFile(cwd, fp);
              have.add(fp);
              added.push({ ...buildMentionAttachment(f), mention: { path: fp, kind: "file" } });
            } catch {
              // 二进制/超限文件无法作为文本附件，已保留 @ 引用
            }
          }
        } else {
          if (!have.has(r.path)) {
            try {
              const f = await readWorkspaceFile(cwd, r.path);
              have.add(r.path);
              added.push({ ...buildMentionAttachment(f), mention: { path: r.path, kind: "file" } });
            } catch {
              // 读取失败不阻塞 @ 引用文本
            }
          }
        }
      } catch (err: unknown) {
        notes.push(`引用 ${r.path} 失败：${errorMessage(err)}`);
      }
    }

    appendAttachmentsForKey(targetKey, added);
    updateDraftForKey(targetKey, (cur) => {
      let next = cur;
      for (const label of labels) {
        next = `${next}${next && !/\s$/.test(next) ? " " : ""}@${label} `;
      }
      return next;
    });
    if (notes.length && activeKey(useStudioStore.getState()) === targetKey) setNotice(notes.join("；"));

    // 仍在原会话时自动聚焦输入框
    if (activeKey(useStudioStore.getState()) === targetKey) {
      requestAnimationFrame(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>('textarea[data-testid="composer-input"], textarea');
        textarea?.focus();
      });
    }
  };

  const processDropData = async (payload: ComposerDropPayload) => {
    const targetKey = activeKey(useStudioStore.getState());
    const internal = (payload.internalRefs && payload.internalRefs.length) ? payload.internalRefs : getActiveDragRefs();
    if (internal && internal.length) {
      await addRefs(internal, targetKey);
      return;
    }
    const cwd = p.currentWorkspace;
    const refs: DragRef[] = [];
    const outside: File[] = [];
    let outsideDirs = 0;
    (payload.files || []).forEach((file) => {
      const dropped = file as DroppedFile;
      const isDir = Boolean(dropped.isDirectory);
      const abs = dropped.path || window.autumnflow?.workbench?.pathForFile?.(file) || "";
      const rel = cwd && abs ? relativeToWorkspace(cwd, abs) : null;
      if (rel !== null && rel !== "") refs.push({ path: rel, kind: isDir ? "dir" : "file" });
      else if (isDir) outsideDirs++;
      else outside.push(file);
    });
    if (refs.length) await addRefs(refs, targetKey);
    if (outside.length) await handleFiles(outside, targetKey);
    if (outsideDirs && activeKey(useStudioStore.getState()) === targetKey) {
      setNotice(`工作区外的文件夹不能直接拖入（${outsideDirs} 个已忽略），请拖入其中的文件。`);
    }
    if (payload.text && !refs.length && !outside.length) {
      const plain = payload.text.trim();
      const match = plain.match(/^@([^\s]+)$/);
      if (match && cwd) {
        const rawPath = match[1].replace(/\/$/, "");
        const isDir = plain.endsWith("/");
        await addRefs([{ path: rawPath, kind: isDir ? "dir" : "file" }], targetKey);
        return;
      }
      updateDraftForKey(targetKey, (cur) => (cur ? `${cur} ${payload.text}` : payload.text!));
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const dt = e.dataTransfer;
    if (!dt) return;
    const targetKey = activeKey(useStudioStore.getState());

    // 1. 优先提取内部拖拽引用（自定义 MIME 或全局活动引用）
    const internal = decodeDragRefs(dt.getData(ACP_PATH_MIME));
    const activeRefs = internal.length ? internal : getActiveDragRefs();
    if (activeRefs && activeRefs.length) {
      await addRefs(activeRefs, targetKey);
      return;
    }

    // 2. 检查从 OS 拖入的文件/目录（通过 DataTransfer.files / webkitGetAsEntry）
    const cwd = p.currentWorkspace;
    const refs: DragRef[] = [];
    const outside: File[] = [];
    const items = Array.from(dt.items || []);
    let outsideDirs = 0;
    Array.from(dt.files || []).forEach((file, i) => {
      const entry = (items[i] as DataTransferItem | undefined)?.webkitGetAsEntry?.();
      const isDir = Boolean(entry?.isDirectory);
      const dropped = file as DroppedFile;
      const abs = dropped.path || window.autumnflow?.workbench?.pathForFile?.(file) || "";
      const rel = cwd && abs ? relativeToWorkspace(cwd, abs) : null;
      if (rel !== null && rel !== "") refs.push({ path: rel, kind: isDir ? "dir" : "file" });
      else if (isDir) outsideDirs++;
      else outside.push(file);
    });
    if (refs.length) await addRefs(refs, targetKey);
    if (outside.length) await handleFiles(outside, targetKey);
    if (outsideDirs && activeKey(useStudioStore.getState()) === targetKey) {
      setNotice(`工作区外的文件夹不能直接拖入（${outsideDirs} 个已忽略），请拖入其中的文件。`);
    }

    // 3. 兜底纯文本拖拽（如由别处拖来的 @文件路径）
    if (!refs.length && !outside.length) {
      const plain = dt.getData("text/plain")?.trim();
      if (plain) {
        const match = plain.match(/^@([^\s]+)$/);
        if (match && cwd) {
          const rawPath = match[1].replace(/\/$/, "");
          const isDir = plain.endsWith("/");
          await addRefs([{ path: rawPath, kind: isDir ? "dir" : "file" }], targetKey);
          return;
        }
        updateDraftForKey(targetKey, (cur) => (cur ? `${cur} ${plain}` : plain));
      }
    }
  };

  const processDropDataRef = useRef(processDropData);
  processDropDataRef.current = processDropData;
  const currentWorkspaceRef = useRef(p.currentWorkspace);
  currentWorkspaceRef.current = p.currentWorkspace;

  useEffect(() => {
    const handleInsertSnippet = async (e: Event) => {
      const detail = (e as CustomEvent<CodeSnippetPayload>).detail;
      if (!detail) return;
      const targetKey = activeKey(useStudioStore.getState());
      const formatted = formatSnippetPrompt(detail);
      updateDraftForKey(targetKey, (cur) => (cur ? `${cur}\n\n${formatted}\n` : `${formatted}\n`));

      // 如果有当前工作区并且尚未关联附件，补充附件引用
      const cwd = detail.cwd || currentWorkspaceRef.current;
      if (cwd && detail.path) {
        const curAttachments =
          activeKey(useStudioStore.getState()) === targetKey
            ? attachmentsRef.current
            : sessionOf(useStudioStore.getState(), targetKey).attachments;
        const have = new Set(curAttachments.map((a) => a.mention?.path).filter(Boolean));
        if (!have.has(detail.path)) {
          try {
            const f = await readWorkspaceFile(cwd, detail.path);
            appendAttachmentsForKey(targetKey, [{ ...buildMentionAttachment(f), mention: { path: detail.path, kind: "file" } }]);
          } catch {
            // 附件添加失败不阻塞文本插入
          }
        }
      }

      // 仍在原会话时自动聚焦输入框
      if (activeKey(useStudioStore.getState()) === targetKey) {
        requestAnimationFrame(() => {
          const textarea = document.querySelector<HTMLTextAreaElement>('textarea[data-testid="composer-input"], textarea');
          textarea?.focus();
          if (textarea) textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
        });
      }
    };

    const handleComposerDrop = (e: Event) => {
      const detail = (e as CustomEvent<ComposerDropPayload>).detail;
      if (!detail) return;
      void processDropDataRef.current(detail);
    };

    window.addEventListener(ACP_INSERT_SNIPPET_EVENT, handleInsertSnippet);
    window.addEventListener(ACP_COMPOSER_DROP_EVENT, handleComposerDrop);
    return () => {
      window.removeEventListener(ACP_INSERT_SNIPPET_EVENT, handleInsertSnippet);
      window.removeEventListener(ACP_COMPOSER_DROP_EVENT, handleComposerDrop);
    };
  }, []);

  const handlePaste = (e: React.ClipboardEvent) => {
    const files = e.clipboardData?.files;
    if (files && files.length > 0) {
      e.preventDefault();
      handleFiles(files);
    }
  };

  const removeAttachment = (id: string) => {
    const target = p.attachments.find((a) => a.id === id);
    if (target?.preview) URL.revokeObjectURL(target.preview);
    p.setAttachments(p.attachments.filter((x) => x.id !== id));
    if (target?.mention) setComposerText(stripMentionText(composerText, target.mention.path));
  };

  const modelOpt = pickRole(p.configOptions, "model");
  const thinkOpt = pickRole(p.configOptions, "thinking");
  const permOpt = pickRole(p.configOptions, "permission");
  const otherOpts = (p.configOptions || []).filter((o) => o !== modelOpt && o !== thinkOpt && o !== permOpt);
  const currentModelValue = modelOpt ? curVal(modelOpt) : (p.fallbackCurrentModel || "");
  const modelThinking = extractModelThinking(currentModelValue);

  const muted = (text: string, title?: string) => (
    <span className="text-[11px] text-muted-foreground font-mono" title={title}>{text}</span>
  );

  const renderFallbackModel = () => {
    const list = p.fallbackModels || [];
    if (list.length === 0) {
      if (p.sessionLoading) {
        return (
          <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground" title="正在创建会话以加载可用模型">
            <Cpu className="w-3.5 h-3.5 text-signal animate-pulse shrink-0" />
            <span className="inline-flex items-center text-muted-foreground text-[11px]">模型加载中…</span>
          </span>
        );
      }
      return (
        <button
          type="button"
          onClick={() => p.onEnsureSession?.()}
          title={
            p.savedModelLabel
              ? `已记住默认模型：${p.savedModelLabel}（点击加载会话以切换其他模型）`
              : "点击创建会话以加载可用模型"
          }
          className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-primary transition-colors cursor-pointer max-w-[180px] truncate"
        >
          <Cpu className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">{p.savedModelLabel || "点击加载模型"}</span>
        </button>
      );
    }
    return (
      <label className="flex items-center gap-1 text-xs text-muted-foreground" title="该 Agent 未提供模型配置项，使用会话模型目录切换">
        <Cpu className="w-3.5 h-3.5 text-primary shrink-0" />
        <select value={p.fallbackCurrentModel || ""} disabled={p.isStreaming} onChange={(e) => e.target.value && p.onFallbackModel?.(e.target.value)} className="bg-transparent border-0 rounded-lg px-1 py-1 text-xs font-medium text-foreground outline-none cursor-pointer max-w-[170px] @max-md:max-w-[96px] @max-xs:max-w-[52px] truncate disabled:opacity-50 hover:bg-muted/80">
          {list.map((m) => (
            <option key={m.modelId} value={m.modelId} className="bg-card" title={m.description}>{m.name || m.modelId}</option>
          ))}
        </select>
      </label>
    );
  };

  const renderOptionItem = (raw: unknown) => {
    const o = asRecord(raw);
    if (!o) return null;
    if (Array.isArray(o.options)) {
      return (
        <optgroup key={String(o.group ?? o.name ?? "")} label={String(o.name ?? o.group ?? "")} className="bg-card font-semibold text-muted-foreground">
          {o.options.map((rawSub, index) => {
            const sub = asRecord(rawSub);
            if (!sub) return null;
            return (
              <option key={`${String(sub.value)}-${index}`} value={String(sub.value)} className="bg-card font-normal text-foreground" title={typeof sub.description === "string" ? sub.description : undefined}>{String(sub.name ?? sub.value ?? "")}</option>
            );
          })}
        </optgroup>
      );
    }
    return (
      <option key={String(o.value)} value={String(o.value)} className="bg-card font-normal text-foreground" title={typeof o.description === "string" ? o.description : undefined}>{String(o.name ?? o.value ?? "")}</option>
    );
  };

  const optionKey = (opt: ConfigOptionLike) => opt.id || opt.configId || "";

  const renderSelect = (opt: ConfigOptionLike, icon: React.ReactNode) => {
    const id = optionKey(opt);
    return (
      <label key={id} className="flex items-center gap-1 text-xs text-muted-foreground" title={opt.description || opt.name}>
        {icon}
        <select value={curVal(opt)} disabled={p.isStreaming} onChange={(e) => p.onSetConfig?.(id, e.target.value)} className="bg-transparent border-0 rounded-lg px-1 py-1 text-xs font-medium text-foreground outline-none cursor-pointer max-w-[170px] @max-md:max-w-[96px] @max-xs:max-w-[52px] truncate disabled:opacity-50 hover:bg-muted/80">
          {(opt.options || []).map(renderOptionItem)}
        </select>
      </label>
    );
  };

  const activeVariantFamily = useMemo(() => {
    if (!p.modelVariants?.supported || p.modelVariants.families.length === 0) return null;
    return (
      p.modelVariants.families.find((f) => f.id === p.modelVariants?.currentFamily) ??
      p.modelVariants.families[0]
    );
  }, [p.modelVariants]);

  const canSendText = composerText.trim().length > 0;
  const canSendAny = canSendText || p.attachments.length > 0;

  const handleSendClick = () => {
    if (canSendText) {
      const text = composerText.trim();
      clearDraft();
      // Explicit queueing leaves an outstanding approval or form open.
      if (p.onQueue && canCancel) p.onQueue(text);
      else if (p.onSubmitPrompt) p.onSubmitPrompt(text);
      else aui.composer.send();
    } else if (p.attachments.length > 0) p.onSendAttachmentOnly();
  };

  // 服务端区分实时插话和打断后的优先发送。
  const handleSteer = async (interrupt = false) => {
    if (!canSendText) return;
    const text = composerText.trim();
    clearDraft();
    if (interrupt) await p.onInterrupt?.(text);
    else await p.onSteer?.(text);
  };

  return (
    <div
      data-slot="af-composer-dock"
      className="pl-4 pr-[22px] md:pl-6 md:pr-[30px] py-4 bg-background shrink-0 select-none"
    >
      <div className="max-w-3xl xl:max-w-4xl 2xl:max-w-5xl mx-auto space-y-2">
        {notice && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-[12px] text-foreground">
            <ImagePlus className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
            <span className="flex-1">{notice}</span>
            <button aria-label="关闭提示" onClick={() => setNotice(null)} className="text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
          </div>
        )}
        {p.attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 px-1">
            {p.attachments.map((a) => {
              const context = terminalContext(a.block);
              if (context) return <TerminalContextChip key={a.id} context={context} onRemove={() => removeAttachment(a.id)} />;
              return a.mention ? (
                <span
                  key={a.id}
                  data-mention-chip
                  className="inline-flex items-center gap-1 h-6 pl-1.5 pr-1 rounded-full border border-border bg-accent/60 text-[11.5px] font-mono text-foreground"
                  title={`@${a.mention.path} · ${formatFileSize(a.size)}（引用的文件内容随消息发送）`}
                >
                  <AtSign className="w-3 h-3 text-muted-foreground" />
                  <MessageWorkspace.Provider value={p.currentWorkspace ?? null}>
                    <span className="max-w-[220px] truncate"><MessageFileLink value={a.mention.path}>{a.mention.path}</MessageFileLink></span>
                  </MessageWorkspace.Provider>
                  <button aria-label={`移除引用 ${a.mention.path}`} onClick={() => removeAttachment(a.id)} className="ml-0.5 rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-destructive">
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ) : (
              <span key={a.id} className="flex items-center gap-1.5 pl-1.5 pr-2 py-1 rounded-md bg-muted/70 border border-border text-[11px] font-mono text-muted-foreground">
                {a.preview ? (
                  <img src={a.preview} alt={a.name} className="w-6 h-6 rounded object-cover" />
                ) : String(a.block.type) === "image" ? (
                  <ImagePlus className="w-3.5 h-3.5 text-primary" />
                ) : (
                  <Paperclip className="w-3.5 h-3.5 text-primary" />
                )}
                <span className="max-w-[160px] truncate" title={`${a.name} (${a.mimeType}, ${(a.size / 1024).toFixed(1)}KB)`}>{a.name}</span>
                <button onClick={() => removeAttachment(a.id)} className="text-muted-foreground hover:text-destructive ml-0.5">
                  <X className="w-3 h-3" />
                </button>
              </span>
              );
            })}
          </div>
        )}

        <PromptQueue {...p} />

        <ComposerPrimitive.Root className="@container" onSubmit={clearDraft}>
          <div
            data-testid="composer-card"
            className={`relative flex flex-col rounded-xl border bg-card transition-colors ${
              dragOver
                ? "border-ring border-dashed"
                : canCancel
                ? "border-signal/60"
                : "border-input focus-within:border-ring/70"
            }`}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              if (!dragOver) setDragOver(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node)) return;
              setDragOver(false);
            }}
            onDrop={(e) => void handleDrop(e)}
          >
            {dragOver && (
              <div className="absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-muted/90 text-xs text-foreground pointer-events-none">
                松开以引用文件（工作区内变为 @ 引用，工作区外作为附件）
              </div>
            )}
            {slashOpen && (
              <div data-testid="slash-menu" className="absolute bottom-full mb-1.5 left-2 right-2 rounded-lg border border-border bg-popover shadow-lg overflow-hidden z-20 text-xs">
                {p.commands.length === 0 && (
                  <div className="px-3 py-2 text-muted-foreground border-b border-border/60">
                    该智能体暂未提供命令
                    <span className="ml-1 text-muted-foreground/70">{p.connected === false ? "（未连接）" : "（会话建立后智能体可能稍后推送）"}</span>
                  </div>
                )}
                {filtered.length === 0 ? (
                  <div className="px-3 py-2 text-muted-foreground">无匹配命令</div>
                ) : (
                  <div className="max-h-72 overflow-y-auto">
                    {filtered.slice(0, 12).map((c, i) => (
                      <div
                        key={(c.local ? "local:" : "agent:") + c.name}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => applyCommand(c.name)}
                        onMouseEnter={() => setSlashIdx(i)}
                        className={`flex items-center gap-2 px-3 py-1.5 cursor-pointer ${i === slashIdx ? "bg-muted text-foreground" : "text-muted-foreground"}`}
                      >
                        <Command className="w-3 h-3 shrink-0 text-muted-foreground" />
                        <span className="font-mono font-semibold text-foreground">/{c.name}</span>
                        {c.hint && <span className="font-mono text-muted-foreground/70 shrink-0">&lt;{c.hint}&gt;</span>}
                        <span className="truncate flex-1 min-w-0">{c.description || ""}</span>
                        {c.project && (
                          <span
                            title={`项目命令 (${c.source ?? ".agents/commands"})`}
                            className="shrink-0 rounded border border-primary/40 bg-primary/10 px-1 py-px text-[10px] text-primary"
                          >
                            项目
                          </span>
                        )}
                        {c.local && (
                          <span
                            title={
                              c.kind === "prompt"
                                ? "由 AutumnFlow 展开为可视化渲染指令发送给智能体"
                                : "由 AutumnFlow 本地处理，不发送给智能体"
                            }
                            className="shrink-0 rounded border border-border px-1 py-px text-[10px] text-muted-foreground"
                          >
                            {c.kind === "prompt" ? "视图" : "本地"}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                <div className="px-3 py-1 border-t border-border/60 text-[10px] text-muted-foreground/80 flex justify-between gap-2">
                  <span>↑↓ 选择 · Tab/回车 填入 · Esc 关闭</span>
                  {p.isStreaming ? <span className="text-warning">生成中：仅浏览/填入，不会发送</span> : <span>智能体命令以 /命令 文本发送</span>}
                </div>
              </div>
            )}
            {!slashOpen && activeHint && (
              <div className="absolute bottom-full mb-1.5 left-2 rounded-md border border-border bg-popover px-2 py-1 text-[11px] text-muted-foreground shadow z-20">
                <span className="font-mono text-foreground">/{activeHint.name}</span> 参数：<span className="font-mono">{activeHint.hint}</span>
              </div>
            )}
            {mentionOpen && (
              <div className="absolute bottom-full mb-1.5 left-2 right-2 rounded-lg border border-border bg-popover shadow-lg overflow-hidden z-20">
                {!p.currentWorkspace ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">先选择工作区，才能引用其中的文件</div>
                ) : mentionLoading && mentionItems.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground animate-pulse">正在搜索文件…</div>
                ) : mentionItems.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">无匹配文件（Tab 无效，继续输入过滤）</div>
                ) : (
                  <>
                    {mentionItems.slice(0, 8).map((f, i) => (
                      <div key={f.path} onClick={() => applyMention(f.path)} className={`flex items-center gap-2 px-3 py-1.5 cursor-pointer text-xs ${i === mentionIdx ? "bg-muted text-foreground font-medium" : "text-muted-foreground"}`}>
                        <FileText className="w-3 h-3 text-muted-foreground shrink-0" />
                        <span className="font-mono truncate flex-1" title={f.path}>{f.path}</span>
                        <span className="font-mono text-[10px] text-muted-foreground/70 shrink-0 tabular-nums">{formatFileSize(f.size)}</span>
                      </div>
                    ))}
                    {mentionTruncated && (
                      <div className="px-3 py-1 text-[10px] font-mono text-muted-foreground/70 border-t border-border/60">仅显示前 8 个，继续输入过滤</div>
                    )}
                  </>
                )}
              </div>
            )}
            <ComposerPrimitive.Input
              data-testid="composer-input"
              minRows={2}
              maxRows={8}
              // 文本以 store 里的按会话草稿为准：切会话、发送失败还回提示词、
              // 命令/引用插入都只是改这一份，不需要再把内容写回运行时。
              value={composerText}
              onChange={handleInputChange}
              onKeyDown={handleInputKeyDown}
              onPaste={handlePaste}
              placeholder={
                p.isStreaming
                  ? p.supportsSteeringInject
                    ? `${p.agentTitle} 正在响应中…Enter 排队，或点「插话」实时注入当前轮次`
                    : `${p.agentTitle} 正在响应中…可继续编辑，Enter 排队，或点「打断」立即发送`
                  : p.queuePaused
                    ? "队列已暂停，Enter 加入队列，点击「继续队列」后执行"
                    : `给 ${p.agentTitle} 描述任务，@ 引用文件，/ 调用命令`
              }
              className="w-full resize-none bg-transparent px-3.5 pt-3 pb-1.5 text-sm leading-6 text-foreground placeholder:text-muted-foreground/80 focus:outline-none max-h-48 min-h-[48px]"
            />
            <div className="flex items-center justify-between px-3 pb-2 pt-1 text-xs gap-2">
              {/* Left: only model + thinking stay visible; everything else lives in the "…" popover.
                  Container query: narrower composer → pills shrink to icon + truncated label. */}
              <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-nowrap">
                <input ref={fileRef} type="file" multiple accept={p.supportImage ? undefined : ".txt,.md,.json,.js,.ts,.tsx,.py,.log,.csv"} className="hidden" onChange={(e) => handleFiles(e.target.files)} />
                {p.connected ? (
                  <>
                    {p.modelVariants?.supported && p.modelVariants.families.length > 0 && p.onSelectModelVariant ? (
                      <>
                        <div data-testid="composer-model" className="acp-pill flex items-center gap-1 min-w-0 bg-muted/40 hover:bg-muted/70 px-2 py-0.5 rounded-md border border-border/60 transition-colors">
                          <label className="flex items-center gap-1 text-xs text-muted-foreground" title="模型族选择（自动解析思考挡位）">
                            <Cpu className="w-3 h-3 text-muted-foreground shrink-0" />
                            <select
                              value={activeVariantFamily?.id || ""}
                              disabled={p.isStreaming}
                              onChange={(e) => {
                                const nextFamily = p.modelVariants?.families.find((f) => f.id === e.target.value);
                                if (!nextFamily) return;
                                const keepEffort =
                                  p.modelVariants?.currentEffort &&
                                  nextFamily.efforts.some((eff) => eff.value === p.modelVariants?.currentEffort)
                                    ? p.modelVariants.currentEffort
                                    : nextFamily.defaultEffort ?? nextFamily.efforts[0]?.value ?? null;
                                p.onSelectModelVariant?.(nextFamily.id, keepEffort);
                              }}
                              className="bg-transparent border-0 rounded-lg px-1 py-1 text-xs font-medium text-foreground outline-none cursor-pointer max-w-[170px] @max-md:max-w-[96px] @max-xs:max-w-[52px] truncate disabled:opacity-50 hover:bg-muted/80"
                            >
                              {p.modelVariants.families.map((fam) => (
                                <option key={fam.id} value={fam.id} className="bg-card text-foreground">
                                  {fam.label}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        {activeVariantFamily && activeVariantFamily.efforts.length > 0 ? (
                          <div data-testid="composer-effort" className="acp-pill flex items-center gap-1 min-w-0 bg-muted/40 hover:bg-muted/70 px-2 py-0.5 rounded-md border border-border/60 transition-colors">
                            <label className="flex items-center gap-1 text-xs text-muted-foreground" title="推理深度 / 思考档位">
                              <Brain className="w-3 h-3 text-muted-foreground shrink-0" />
                              <select
                                value={p.modelVariants.currentEffort || activeVariantFamily.defaultEffort || activeVariantFamily.efforts[0]?.value || ""}
                                disabled={p.isStreaming}
                                onChange={(e) =>
                                  p.onSelectModelVariant?.(activeVariantFamily.id, e.target.value || null)
                                }
                                className="bg-transparent border-0 rounded-lg px-1 py-1 text-xs font-medium text-foreground outline-none cursor-pointer max-w-[110px] truncate disabled:opacity-50 hover:bg-muted/80"
                              >
                                {activeVariantFamily.efforts.map((eff) => (
                                  <option key={eff.value} value={eff.value} className="bg-card text-foreground">
                                    {eff.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                        ) : thinkOpt ? (
                          <div data-testid="composer-effort" className="acp-pill flex items-center gap-1 min-w-0 bg-muted/40 hover:bg-muted/70 px-2 py-0.5 rounded-md border border-border/60 transition-colors">
                            {renderSelect(thinkOpt, <Brain className="w-3 h-3 text-muted-foreground shrink-0" />)}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <div data-testid="composer-model" className="acp-pill flex items-center gap-1 min-w-0 bg-muted/40 hover:bg-muted/70 px-2 py-0.5 rounded-md border border-border/60 transition-colors">
                          {modelOpt ? renderSelect(modelOpt, <Cpu className="w-3 h-3 text-muted-foreground shrink-0" />) : renderFallbackModel()}
                        </div>
                        {thinkOpt ? (
                          <div data-testid="composer-effort" className="acp-pill flex items-center gap-1 min-w-0 bg-muted/40 hover:bg-muted/70 px-2 py-0.5 rounded-md border border-border/60 transition-colors">
                            {renderSelect(thinkOpt, <Brain className="w-3 h-3 text-muted-foreground shrink-0" />)}
                          </div>
                        ) : modelThinking ? (
                          <span className="hidden @sm:flex items-center gap-1 text-[11px] font-mono text-muted-foreground px-1.5 py-0.5 whitespace-nowrap" title={`思考: ${modelThinking}`}>
                            <Brain className="w-3 h-3 text-muted-foreground shrink-0" />
                            {modelThinking}
                          </span>
                        ) : null}
                      </>
                    )}
                  </>
                ) : (
                  <span className="text-[11px] text-muted-foreground whitespace-nowrap">未连接</span>
                )}

                {/* "…" popover: attach, /, permission (Auto review), mode, other options, model catalog */}
                <div className="relative shrink-0 flex items-center gap-1" ref={moreRef}>
                  <button
                    type="button"
                    onClick={() => setMoreOpen((v) => !v)}
                    title="更多：附件、命令、权限、宿主审批策略与其他选项"
                    aria-label="更多输入选项"
                    aria-expanded={moreOpen}
                    data-testid="composer-more"
                    className={`w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent transition-colors ${moreOpen ? "bg-accent text-foreground" : ""}`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                  </button>
                  {p.approvalMode && p.approvalMode !== "ask" && (
                    <button
                      type="button"
                      data-testid="composer-approval-pill"
                      onClick={() => setMoreOpen((v) => !v)}
                      title={
                        p.approvalMode === "auto_all"
                          ? "宿主审批：全自动（提问、安全警告与高危运维仍需确认）"
                          : "宿主审批：只读自动放行（写入与命令需确认）"
                      }
                      className="h-6 px-1.5 rounded-md border border-success/30 bg-success/10 text-[10px] font-medium text-success hover:bg-success/15 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {p.approvalMode === "auto_all" ? "全自动" : "只读自动"}
                    </button>
                  )}
                  {moreOpen && (
                    <div role="dialog" aria-label="更多输入选项" className="absolute bottom-full mb-2 left-0 w-72 rounded-lg border border-border bg-popover shadow-lg z-30 p-2 text-xs space-y-1.5">
                      <div className="flex items-center gap-1 pb-1 border-b border-border/60">
                        <button type="button" onClick={() => { setMoreOpen(false); fileRef.current?.click(); }} title={p.supportImage ? "附加文件或图片（可拖拽 / 粘贴）" : "附加文本文件"} className="flex-1 h-7 rounded-md flex items-center justify-center gap-1.5 text-muted-foreground hover:text-foreground hover:bg-accent">
                          <Paperclip className="w-3.5 h-3.5" /> 附件
                        </button>
                        <button type="button" onClick={() => { setMoreOpen(false); setComposerText("/" + composerText.trimStart()); }} title="打开命令菜单" className="flex-1 h-7 rounded-md flex items-center justify-center gap-1.5 text-muted-foreground hover:text-foreground hover:bg-accent">
                          <span className="font-mono">/</span> 命令
                        </button>
                        {p.onBrowseModels && (
                          <button type="button" onClick={() => { setMoreOpen(false); p.onBrowseModels?.(); }} title={p.hasModelCatalog ? "浏览 / 发现模型库" : "发现可用模型"} className="flex-1 h-7 rounded-md flex items-center justify-center gap-1.5 text-muted-foreground hover:text-foreground hover:bg-accent">
                            <LayoutGrid className="w-3.5 h-3.5" /> 模型库
                          </button>
                        )}
                      </div>
                      {(p.connected || Boolean(permOpt) || Boolean(p.modes?.availableModes?.length)) && (
                        <div className="space-y-1 pt-0.5">
                          {permOpt ? (
                            <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 rounded-md hover:bg-muted/50">
                              <span className="text-muted-foreground">权限</span>
                              {renderSelect(permOpt, <ShieldCheck className="w-3 h-3 text-muted-foreground shrink-0" />)}
                            </div>
                          ) : p.modes?.availableModes && p.modes.availableModes.length > 0 && p.onSetMode ? (
                            <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 rounded-md hover:bg-muted/50">
                              <span className="text-muted-foreground">权限</span>
                              <label className="flex items-center gap-1 text-xs">
                                <ShieldCheck className="w-3 h-3 text-muted-foreground shrink-0" />
                                <select
                                  value={p.modes.currentModeId || p.modes.availableModes[0]?.id || ""}
                                  disabled={p.isStreaming}
                                  onChange={(e) => p.onSetMode?.(e.target.value)}
                                  className="bg-transparent border-0 rounded px-1 py-0.5 text-xs font-medium text-foreground outline-none cursor-pointer max-w-[140px] truncate disabled:opacity-50"
                                >
                                  {p.modes.availableModes.map((mode) => (
                                    <option
                                      key={mode.id}
                                      value={mode.id}
                                      title={mode.description}
                                      className="bg-card text-foreground"
                                    >
                                      {mode.name || mode.id}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </div>
                          ) : (
                            <div className="px-1.5 py-0.5 text-muted-foreground/70" title="该 Agent 未提供权限配置">权限：—</div>
                          )}
                          {otherOpts.map((opt) => {
                            const id = optionKey(opt);
                            return opt.type === "boolean" ? (
                              <label key={id} className="flex items-center justify-between gap-2 px-1.5 py-1 rounded-md hover:bg-muted/50 cursor-pointer select-none" title={opt.description || opt.name}>
                                <span className="text-muted-foreground">{opt.name || id}</span>
                                <input type="checkbox" checked={Boolean(opt.currentValue)} disabled={p.isStreaming} onChange={(e) => p.onSetConfig?.(id, e.target.checked)} className="rounded border-border text-primary focus:ring-primary/20" />
                              </label>
                            ) : (
                              <div key={id} className="flex items-center justify-between gap-2 px-1.5 py-0.5 rounded-md hover:bg-muted/50">
                                <span className="text-muted-foreground truncate">{opt.name || id}</span>
                                {renderSelect(opt, <Settings2 className="w-3 h-3 text-muted-foreground shrink-0" />)}
                              </div>
                            );
                          })}
                          {!thinkOpt && !modelThinking && <div className="px-1.5 py-0.5 text-muted-foreground/70">思考：该 Agent 未提供独立思考等级</div>}
                        </div>
                      )}
                      {p.onSetApprovalMode && (
                        <div className="pt-1.5 border-t border-border/60 space-y-1.5" data-testid="host-approval-section">
                          <div className="flex items-center justify-between px-1">
                            <span className="text-[11px] font-medium text-muted-foreground">宿主审批策略</span>
                            {p.approvalEnforcement === "host" && (
                              <span className="text-[10px] font-mono text-warning" title="该运行时由宿主裁决权限请求">
                                宿主裁决
                              </span>
                            )}
                          </div>
                          <div className="grid grid-cols-3 gap-1">
                            {(
                              [
                                { id: "auto_all", label: "全自动" },
                                { id: "auto_readonly", label: "只读自动" },
                                { id: "ask", label: "人工审批" },
                              ] as const
                            ).map((item) => {
                              const selected = (p.approvalMode ?? "ask") === item.id;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  data-approval-mode={item.id}
                                  aria-pressed={selected}
                                  onClick={() => p.onSetApprovalMode?.(item.id)}
                                  className={`h-6.5 rounded-md border text-[11px] font-medium transition-colors cursor-pointer ${
                                    selected
                                      ? "border-primary bg-primary text-primary-foreground"
                                      : "border-border bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted"
                                  }`}
                                >
                                  {item.label}
                                </button>
                              );
                            })}
                          </div>
                          <div className="px-1 text-[10px] text-muted-foreground/75 leading-snug">
                            提问、安全警告与高危运维操作在任何模式下均强制人工确认。
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Right actions: Clear and Send */}
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={p.onClear}
                  disabled={p.isStreaming}
                  title="清空聊天记录"
                  aria-label="清空聊天记录"
                  className="w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-destructive hover:bg-accent transition-colors disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>

                {canCancel ? (
                  <>
                    {canSendAny && (
                      <button
                        type="button"
                        onClick={handleSendClick}
                        title={p.queuePaused ? "加入已暂停的队列" : "加入队列，保留待处理的审批和表单"}
                        className="h-7 px-2 rounded-md border border-border text-muted-foreground hover:text-foreground hover:bg-accent flex items-center gap-1 text-xs font-medium cursor-pointer transition-colors"
                      >
                        <Clock className="w-3 h-3" />
                        <span>排队</span>
                      </button>
                    )}
                    {canSendText && p.onSteer && (
                      <button
                        type="button"
                        onClick={() => void handleSteer()}
                        title={
                          p.supportsSteeringInject
                            ? "原生插话：不打断当前推理，实时将新指令注入本轮执行"
                            : "打断当前生成，优先执行此消息"
                        }
                        className="h-7 px-2.5 rounded-md border border-signal/50 text-signal hover:bg-signal/10 flex items-center gap-1 text-xs font-medium cursor-pointer transition-colors"
                      >
                        <Zap className="w-3 h-3" />
                        <span>{p.supportsSteeringInject ? "插话" : "打断"}</span>
                      </button>
                    )}
                    {canSendText && p.supportsSteeringInject && p.onInterrupt && (
                      <Button type="button" size="xs" variant="ghost" title="停止当前轮次，优先执行新消息" onClick={() => void handleSteer(true)}>
                        打断
                      </Button>
                    )}
                    <ComposerPrimitive.Cancel asChild>
                      <button
                        type="button"
                        title="停止生成"
                        className="h-7 px-2.5 rounded-md border border-border bg-secondary text-foreground hover:bg-accent flex items-center gap-1.5 text-xs font-medium cursor-pointer"
                      >
                        <Square className="w-3 h-3 fill-current" />
                        <span>停止</span>
                      </button>
                    </ComposerPrimitive.Cancel>
                  </>
                ) : (
                  <ComposerPrimitive.Send asChild>
                    <button
                      type="button"
                      data-testid="composer-send"
                      aria-label={p.queuePaused ? "加入已暂停的队列" : "发送消息"}
                      onClick={(e) => {
                        if (!canSendText && p.attachments.length > 0) {
                          e.preventDefault();
                          p.onSendAttachmentOnly();
                          return;
                        }
                        if (canSendText) clearDraft();
                      }}
                      disabled={!canSendAny || (p.isStreaming && !canSendText)}
                      title={p.queuePaused ? "加入已暂停的队列" : p.isStreaming ? "排队" : "发送消息"}
                      className={`h-7 w-7 rounded-md flex items-center justify-center transition-colors cursor-pointer ${
                        canSendText || (!p.isStreaming && canSendAny)
                          ? "bg-primary text-primary-foreground hover:bg-primary/90"
                          : "bg-muted text-muted-foreground/60 cursor-not-allowed"
                      }`}
                    >
                      {p.queuePaused ? <Clock className="size-4" /> : <ArrowUp className="size-4" />}
                    </button>
                  </ComposerPrimitive.Send>
                )}
              </div>
            </div>
          </div>
        </ComposerPrimitive.Root>

        {/* Antigravity Local Target Tag & Workspace Menu */}
        <div className="@container flex items-center justify-between gap-2 pt-0.5 px-1 text-xs text-muted-foreground select-none relative whitespace-nowrap">
          <div className="relative" ref={localMenuRef}>
            {(() => {
              const env = getWorkspaceEnv();
              const envLabel = env.startsWith("wsl_") ? `WSL: ${env.replace(/^wsl_/, "")}` : env.startsWith("remote") ? "远端" : "本机";
              return (
                <button
                  type="button"
                  onClick={() => setLocalMenuOpen(!localMenuOpen)}
                  className="inline-flex items-center gap-1.5 h-6 px-1.5 rounded-md hover:bg-accent text-[11px] text-muted-foreground hover:text-foreground cursor-pointer transition-colors"
                >
                  <Laptop className="w-3 h-3" />
                  <span>{envLabel}</span>
                  <ChevronDown className="w-2.5 h-2.5 opacity-60" />
                </button>
              );
            })()}

            {localMenuOpen && (
              <div className="absolute left-0 bottom-full mb-1.5 w-72 p-1 rounded-lg border border-border bg-popover shadow-lg text-xs z-50 space-y-1">
                {/* Current Workspace Header */}
                <div className="px-2 py-1.5 border-b border-border/50">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground flex items-center gap-1.5">
                      <Folder className="w-3.5 h-3.5 text-primary" />
                      {p.currentWorkspace
                        ? p.currentWorkspace.split(/[/\\]/).filter(Boolean).pop()
                        : "未绑定工作区"}
                    </span>
                    {p.currentWorkspace && (
                      <button
                        type="button"
                        onClick={handleRevealInExplorer}
                        title="在资源管理器中定位"
                        className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                  {p.currentWorkspace && (
                    <div className="text-[10px] font-mono text-muted-foreground/70 truncate mt-0.5" title={p.currentWorkspace}>
                      {p.currentWorkspace}
                    </div>
                  )}
                </div>

                {/* Workspace Actions */}
                <div className="space-y-0.5">
                  <button
                    type="button"
                    onClick={handleOpenFolder}
                    className="w-full flex items-center justify-between px-2 py-1.5 rounded-md text-foreground hover:bg-muted/80 text-left transition-colors"
                  >
                    <div className="flex items-center gap-2">
                      <FolderOpen className="w-3.5 h-3.5 text-primary" />
                      <span>打开本地项目 / 文件夹…</span>
                    </div>
                    <kbd className="text-[9px] font-mono bg-muted px-1 py-0.5 rounded text-muted-foreground border border-border/50">
                      Ctrl+O
                    </kbd>
                  </button>

                  {p.onOpenChanges && (
                    <button
                      type="button"
                      onClick={() => {
                        setLocalMenuOpen(false);
                        p.onOpenChanges?.();
                      }}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 text-left transition-colors"
                    >
                      <FileDiff className="w-3.5 h-3.5" />
                      <span>查看 Git 代码变更 (Diff)</span>
                    </button>
                  )}

                  {p.onToggleTerminal && (
                    <button
                      type="button"
                      onClick={() => {
                        setLocalMenuOpen(false);
                        p.onToggleTerminal?.();
                      }}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/80 text-left transition-colors"
                    >
                      <Terminal className="w-3.5 h-3.5" />
                      <span>打开集成终端</span>
                    </button>
                  )}
                </div>

                {/* Recent Projects (if any) */}
                {p.recentWorkspaces && p.recentWorkspaces.length > 0 && (
                  <div className="pt-1 border-t border-border/50">
                    <div className="px-2 py-1 text-[10px] font-semibold text-muted-foreground flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      <span>最近项目</span>
                    </div>
                    <div className="max-h-28 overflow-y-auto space-y-0.5">
                      {p.recentWorkspaces.slice(0, 4).map((rw) => (
                        <button
                          key={rw.path}
                          type="button"
                          onClick={() => {
                            setLocalMenuOpen(false);
                            p.onSelectWorkspace?.(rw.path, rw.name);
                          }}
                          className={`w-full flex items-center justify-between px-2 py-1 rounded text-left text-[11px] transition-colors ${
                            p.currentWorkspace === rw.path
                              ? "bg-muted text-foreground font-medium"
                              : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
                          }`}
                        >
                          <span className="truncate">{rw.name || rw.path.split(/[/\\]/).pop()}</span>
                          {p.currentWorkspace === rw.path && <Check className="w-3 h-3 text-primary shrink-0" />}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Environment Status info */}
                <div className="px-2 py-1.5 pt-1 border-t border-border/50 text-[10px] text-muted-foreground/80 flex items-center justify-between">
                  <span>运行在本机</span>
                  <span className="w-1.5 h-1.5 rounded-full bg-success" />
                </div>
              </div>
            )}
          </div>

          <div className="text-[11px] font-mono text-muted-foreground/70 hidden @md:block truncate min-w-0">
            {p.isStreaming
              ? p.supportsSteeringInject
                ? "Enter 排队 · 插话实时注入 · Shift+Enter 换行"
                : "Enter 排队 · 打断并发送 · Shift+Enter 换行"
              : p.queuePaused ? "Enter 排队 · 队列已暂停" : "Enter 发送 · Shift+Enter 换行 · / 命令"}
          </div>
        </div>
      </div>
    </div>
  );
};
