/**
 * Persistent client-side storage for user-uploaded wallpaper photos.
 *
 * Uses IndexedDB (instead of localStorage's ~5 MB cap) so high-resolution
 * local photos persist reliably across reloads without quota crashes, with
 * automatic Canvas downscaling (> 2560 px) to keep GPU texture memory lean.
 */

const DB_NAME = "autumnflow_appearance_v1";
const STORE_NAME = "wallpapers";
const ACTIVE_KEY = "active_wallpaper";
const MAX_WALLPAPER_DIMENSION = 2560;
const FALLBACK_STORAGE_KEY = "autumnflow_wallpaper_fallback_v1";

function openWallpaperDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Failed to read wallpaper image"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read wallpaper image"));
    reader.readAsDataURL(blob);
  });
}

/**
 * Downscales overly huge images (> 2560px) to crisp WebP/JPEG while leaving
 * animated GIFs and moderately sized images untouched.
 */
async function prepareWallpaperBlob(file: File): Promise<Blob> {
  if (
    file.type === "image/gif" ||
    file.size <= 1.5 * 1024 * 1024 ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return file;
  }
  const objectUrl = typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
    ? URL.createObjectURL(file)
    : null;
  if (!objectUrl) return file;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Image decode timeout")), 3000);
      const el = new Image();
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Invalid image"));
      };
      el.src = objectUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w <= MAX_WALLPAPER_DIMENSION && h <= MAX_WALLPAPER_DIMENSION && file.size <= 4 * 1024 * 1024) {
      return file;
    }
    const scale = Math.min(1, MAX_WALLPAPER_DIMENSION / Math.max(w, h, 1));
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, targetW, targetH);
    const encoded = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/webp", 0.88);
    });
    return encoded ?? file;
  } catch {
    return file;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function saveWallpaperBlob(file: File): Promise<string> {
  const prepared = await prepareWallpaperBlob(file);
  const db = await openWallpaperDb();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(prepared, ACTIVE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
      });
      db.close();
      if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        return URL.createObjectURL(prepared);
      }
      return await readBlobAsDataUrl(prepared);
    } catch {
      db.close();
    }
  }

  // Fallback for environments without IndexedDB (e.g. unit tests / restricted mode)
  const dataUrl = await readBlobAsDataUrl(prepared);
  try {
    if (typeof localStorage !== "undefined" && dataUrl.length < 3_500_000) {
      localStorage.setItem(FALLBACK_STORAGE_KEY, dataUrl);
    }
  } catch {
    // best-effort fallback
  }
  return dataUrl;
}

export async function loadWallpaperUrl(): Promise<string | null> {
  const db = await openWallpaperDb();
  if (db) {
    try {
      const value = await new Promise<unknown>((resolve) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(ACTIVE_KEY);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      });
      db.close();
      if (value instanceof Blob) {
        if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          return URL.createObjectURL(value);
        }
        return await readBlobAsDataUrl(value);
      }
      if (typeof value === "string" && value.length > 0) {
        return value;
      }
    } catch {
      db.close();
    }
  }

  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(FALLBACK_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
  return null;
}

export async function clearWallpaperBlob(): Promise<void> {
  const db = await openWallpaperDb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(ACTIVE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    } finally {
      db.close();
    }
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(FALLBACK_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}
