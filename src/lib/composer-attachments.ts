/**
 * Shared client-side attachment processing for `AcpComposer` and `PromptQueue`
 * inline editing: clipboard screenshot extraction, image downscaling, size &
 * capability validation, and typed `Attachment` construction.
 */
import type { Attachment } from "@/lib/universal-api";
import { classifyOutsideFile, OUTSIDE_FILE_MAX } from "@/lib/composer-drop";

const TEXTISH =
  /^(text\/|application\/(json|javascript|typescript|xml|x-www-form-urlencoded)|.*\+(json|xml)$)/;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function revokeBlobPreview(preview: string | undefined): void {
  if (preview && preview.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(preview);
  }
}

/**
 * Extract pasted files/screenshots from a ClipboardEvent's DataTransfer.
 * Falls back to `clipboardData.items` when `clipboardData.files` is empty
 * (common with desktop screenshot clipboards).
 */
export function extractClipboardFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const direct = Array.from(clipboardData.files ?? []);
  if (direct.length > 0) return direct;
  const fromItems: File[] = [];
  for (const item of Array.from(clipboardData.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) fromItems.push(file);
  }
  return fromItems;
}

function readLocalFile(file: File, supportImage: boolean): Promise<{ text?: string; dataUrl?: string }> {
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

function defaultImageName(mimeType: string): string {
  if (mimeType === "image/jpeg") return "pasted-image.jpg";
  if (mimeType === "image/webp") return "pasted-image.webp";
  if (mimeType === "image/gif") return "pasted-image.gif";
  return "pasted-image.png";
}

export interface ProcessComposerFilesOptions {
  supportImage: boolean;
  agentTitle?: string;
}

export interface ProcessComposerFilesResult {
  added: Attachment[];
  notices: string[];
  errors: string[];
}

export async function processComposerFiles(
  files: FileList | readonly File[] | null | undefined,
  options: ProcessComposerFilesOptions,
): Promise<ProcessComposerFilesResult> {
  if (!files || files.length === 0) {
    return { added: [], notices: [], errors: [] };
  }
  const added: Attachment[] = [];
  const rejectedImages: string[] = [];
  const tooBig: string[] = [];
  const errors: string[] = [];

  for (const file of Array.from(files)) {
    const kind = classifyOutsideFile(file, options.supportImage);
    if (kind === "reject-image") {
      rejectedImages.push(file.name || "图片");
      continue;
    }
    if (kind === "reject-size") {
      tooBig.push(file.name || "文件");
      continue;
    }
    try {
      const id = `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      if (kind === "image") {
        const { dataUrl } = await readLocalFile(file, true);
        if (!dataUrl) continue;
        const mimeType = file.type || "image/png";
        const name = file.name || defaultImageName(mimeType);
        let payload = dataUrl.split(",")[1] || "";
        let size = file.size;
        let preview: string | undefined;
        try {
          preview = typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : dataUrl;
        } catch {
          preview = dataUrl;
        }
        try {
          const small = await downscaleImage(dataUrl, mimeType);
          payload = small.split(",")[1] || payload;
          size = Math.round((payload.length * 3) / 4);
        } catch (err) {
          console.debug("[composer-attachments] 图片压缩失败，已回退原图 (已忽略):", err);
        }
        added.push({
          id,
          name,
          mimeType,
          size,
          preview,
          block: {
            type: "image",
            data: payload,
            mimeType,
            name,
          },
        });
      } else if (kind === "text") {
        const { text } = await readLocalFile(file, false);
        const name = file.name || "attachment.txt";
        added.push({
          id,
          name,
          mimeType: file.type || "text/plain",
          size: file.size,
          block: {
            type: "resource",
            uri: `file:///${name}`,
            mimeType: file.type || "text/plain",
            text: text ?? "",
            blob: null,
          },
        });
      } else {
        const name = file.name || "attachment";
        added.push({
          id,
          name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          block: {
            type: "resource_link",
            name,
            uri: `file:///${name}`,
            mimeType: file.type || null,
          },
        });
      }
    } catch (err: unknown) {
      errors.push(`附件 ${file.name || "文件"} 读取失败: ${errorMessage(err)}`);
    }
  }

  const notices: string[] = [];
  if (rejectedImages.length) {
    notices.push(
      `${options.agentTitle || "当前智能体"} 不支持图片输入（未声明 image 能力），已忽略：${rejectedImages.join("、")}。可换用支持图片的智能体，或把图片保存到工作区后用 @ 引用路径。`,
    );
  }
  if (tooBig.length) {
    notices.push(`超过 ${OUTSIDE_FILE_MAX / 1024 / 1024}MB 的文件未添加：${tooBig.join("、")}`);
  }
  return { added, notices, errors };
}
