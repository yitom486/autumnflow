import { create } from "zustand";
import {
  BUILTIN_THEME_SKIN_MAP,
  DEFAULT_CUSTOM_THEME,
  DEFAULT_WALLPAPER_CONFIG,
  MANAGED_THEME_CSS_VARS,
  deriveThemeTokens,
  normalizeHex,
  type BaseThemeMode,
  type BuiltinThemeSkinId,
  type CustomThemeConfig,
  type SavedCustomThemePreset,
  type ThemeSkinId,
  type WallpaperConfig,
} from "@/lib/theme-presets";
import {
  clearWallpaperBlob,
  loadWallpaperUrl,
  saveWallpaperBlob,
} from "@/lib/wallpaper-storage";

export type ThemeId = BaseThemeMode;
export type {
  BuiltinThemeSkinId,
  CustomThemeConfig,
  SavedCustomThemePreset,
  ThemeSkinId,
  WallpaperConfig,
};

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  description: string;
  badge: string;
  overlayColor: string;
  overlaySymbolColor: string;
  isDark: boolean;
}

export const THEMES: Record<ThemeId, ThemeMeta> = {
  dark: {
    id: "dark",
    name: "深色",
    description: "默认。中性深灰底色（vercel 配色，底色抬亮到 7%）",
    badge: "Dark",
    overlayColor: "#171717",
    overlaySymbolColor: "#a5a5a5",
    isDark: true,
  },
  oled: {
    id: "oled",
    name: "纯黑",
    description: "纯黑底色，适合 OLED 屏幕",
    badge: "OLED",
    overlayColor: "#080808",
    overlaySymbolColor: "#a5a5a5",
    isDark: true,
  },
  dim: {
    id: "dim",
    name: "暗灰",
    description: "中灰底色，对比更柔和，适合长时间使用",
    badge: "Dim",
    overlayColor: "#202020",
    overlaySymbolColor: "#b0b0b0",
    isDark: true,
  },
  light: {
    id: "light",
    name: "浅色",
    description: "近白底色，适合白天和投屏",
    badge: "Light",
    overlayColor: "#fcfcfc",
    overlaySymbolColor: "#525252",
    isDark: false,
  },
};

const THEME_STORAGE_KEY = "autumnflow_theme_v1";
const LEGACY_THEME_STORAGE_KEY = "acp_studio_theme_v1";
const APPEARANCE_STORAGE_KEY = "autumnflow_appearance_v1";

interface PersistedAppearance {
  skin: ThemeSkinId;
  customTheme: CustomThemeConfig;
  wallpaper: WallpaperConfig;
}

function isValidSkin(value: unknown): value is ThemeSkinId {
  return (
    value === "custom" ||
    (typeof value === "string" && Object.prototype.hasOwnProperty.call(BUILTIN_THEME_SKIN_MAP, value))
  );
}

function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
}

function getInitialTheme(): ThemeId {
  try {
    if (typeof localStorage !== "undefined") {
      const saved = (localStorage.getItem(THEME_STORAGE_KEY) ||
        localStorage.getItem(LEGACY_THEME_STORAGE_KEY)) as ThemeId | null;
      if (saved && saved in THEMES) {
        try {
          localStorage.setItem(THEME_STORAGE_KEY, saved);
          localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
        } catch {
          // best effort
        }
        return saved;
      }
    }
  } catch {
    // fallback
  }
  return "dark";
}

function getInitialAppearance(): PersistedAppearance {
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedAppearance>;
        const skin: ThemeSkinId = isValidSkin(parsed.skin) ? parsed.skin : "autumn";
        const c = parsed.customTheme;
        const savedPresets: SavedCustomThemePreset[] = Array.isArray(c?.savedPresets)
          ? c.savedPresets
              .filter(
                (p): p is SavedCustomThemePreset =>
                  Boolean(p) &&
                  typeof p.id === "string" &&
                  typeof p.name === "string" &&
                  typeof p.accentHex === "string",
              )
              .slice(0, 12)
              .map((p) => ({
                id: p.id,
                name: p.name.slice(0, 24),
                accentHex: normalizeHex(p.accentHex, DEFAULT_CUSTOM_THEME.accentHex),
                surfaceHex: p.surfaceHex ? normalizeHex(p.surfaceHex) : null,
                tintStrength: clamp(Number(p.tintStrength ?? 36), 0, 100),
              }))
          : [];
        const customTheme: CustomThemeConfig = {
          accentHex:
            typeof c?.accentHex === "string"
              ? normalizeHex(c.accentHex, DEFAULT_CUSTOM_THEME.accentHex)
              : DEFAULT_CUSTOM_THEME.accentHex,
          surfaceHex: typeof c?.surfaceHex === "string" ? normalizeHex(c.surfaceHex) : null,
          tintStrength: clamp(Number(c?.tintStrength ?? DEFAULT_CUSTOM_THEME.tintStrength), 0, 100),
          activePresetId: typeof c?.activePresetId === "string" ? c.activePresetId : null,
          savedPresets,
        };
        const w = parsed.wallpaper;
        const wallpaper: WallpaperConfig = {
          enabled: typeof w?.enabled === "boolean" ? w.enabled : DEFAULT_WALLPAPER_CONFIG.enabled,
          hasImage: typeof w?.hasImage === "boolean" ? w.hasImage : false,
          imageName: typeof w?.imageName === "string" ? w.imageName : null,
          opacity: clamp(Number(w?.opacity ?? DEFAULT_WALLPAPER_CONFIG.opacity), 0.05, 1),
          blur: clamp(Number(w?.blur ?? DEFAULT_WALLPAPER_CONFIG.blur), 0, 24),
          surfaceOpacity: clamp(
            Number(w?.surfaceOpacity ?? DEFAULT_WALLPAPER_CONFIG.surfaceOpacity),
            0.45,
            0.98,
          ),
          fit: w?.fit === "contain" ? "contain" : "cover",
          scope: w?.scope === "chat" ? "chat" : "window",
        };
        return { skin, customTheme, wallpaper };
      }
    }
  } catch {
    // fallback to defaults
  }
  return {
    skin: "autumn",
    customTheme: DEFAULT_CUSTOM_THEME,
    wallpaper: DEFAULT_WALLPAPER_CONFIG,
  };
}

function persistAppearance(next: PersistedAppearance): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore quota / private mode
  }
}

let titleBarOverlayRetryTimer: ReturnType<typeof setTimeout> | null = null;

function syncTitleBarOverlay(color: string, symbolColor: string) {
  if (typeof window === "undefined") return;
  const apply = (): boolean => {
    if (typeof window === "undefined") return false;
    const setOverlay = window.autumnflow?.setTitleBarOverlay;
    if (typeof setOverlay === "function") {
      setOverlay({
        color,
        symbolColor,
        height: 32,
      }).catch(() => {});
      return true;
    }
    return false;
  };
  if (titleBarOverlayRetryTimer !== null) {
    clearTimeout(titleBarOverlayRetryTimer);
    titleBarOverlayRetryTimer = null;
  }
  if (apply()) return;
  if (typeof setTimeout !== "undefined") {
    const timer = setTimeout(() => {
      titleBarOverlayRetryTimer = null;
      apply();
    }, 100);
    if (
      typeof timer === "object" &&
      timer !== null &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    titleBarOverlayRetryTimer = timer;
  }
}

function syncWallpaperAttributes(wallpaper: WallpaperConfig, hasLoadedUrl: boolean) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const active = wallpaper.enabled && wallpaper.hasImage && hasLoadedUrl;
  root.setAttribute("data-wallpaper", active ? "on" : "off");
  root.setAttribute("data-wallpaper-scope", wallpaper.scope);
  if (active) {
    const surface = clamp(wallpaper.surfaceOpacity, 0.45, 0.98);
    const sidebar = clamp(surface * 0.94, 0.42, 0.96);
    const card = clamp(surface * 1.03, 0.55, 0.98);
    root.style.setProperty("--af-surface-alpha", surface.toFixed(2));
    root.style.setProperty("--af-sidebar-alpha", sidebar.toFixed(2));
    root.style.setProperty("--af-card-alpha", card.toFixed(2));
  } else {
    root.style.removeProperty("--af-surface-alpha");
    root.style.removeProperty("--af-sidebar-alpha");
    root.style.removeProperty("--af-card-alpha");
  }
}

function setThemeAttributes(
  themeId: ThemeId,
  skin: ThemeSkinId,
  customTheme: CustomThemeConfig,
  wallpaper: WallpaperConfig,
  hasLoadedWallpaper: boolean,
) {
  const meta = THEMES[themeId] || THEMES.dark;
  const root = document.documentElement;
  root.setAttribute("data-theme", meta.id);
  root.setAttribute("data-skin", skin);
  root.classList.toggle("dark", meta.isDark);
  root.classList.toggle("light", !meta.isDark);

  const derived = deriveThemeTokens(meta.id, skin, customTheme);
  for (const key of MANAGED_THEME_CSS_VARS) {
    const value = derived.cssVars[key];
    if (value !== undefined) {
      root.style.setProperty(key, value);
    } else {
      root.style.removeProperty(key);
    }
  }

  syncWallpaperAttributes(wallpaper, hasLoadedWallpaper);
  syncTitleBarOverlay(derived.overlayColor, derived.overlaySymbolColor);
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => { finished: Promise<unknown> };
};

/** 浏览器支持 View Transitions 且用户没开“减少动态效果”时才做交叉淡化。 */
export function canAnimateThemeSwitch(doc: Document = document, win: Window = window): boolean {
  if (typeof (doc as ViewTransitionDocument).startViewTransition !== "function") return false;
  try {
    return !win.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return true;
  }
}

function applyAppearanceToDOM(
  themeId: ThemeId,
  skin: ThemeSkinId,
  customTheme: CustomThemeConfig,
  wallpaper: WallpaperConfig,
  hasLoadedWallpaper: boolean,
  animate = false,
) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const commit = () =>
    setThemeAttributes(themeId, skin, customTheme, wallpaper, hasLoadedWallpaper);

  if (!animate) {
    commit();
    return;
  }

  root.classList.add("theme-transitioning");
  const cleanup = () => {
    requestAnimationFrame(() =>
      requestAnimationFrame(() => root.classList.remove("theme-transitioning")),
    );
  };
  if (canAnimateThemeSwitch()) {
    try {
      const startViewTransition = (document as ViewTransitionDocument).startViewTransition;
      if (startViewTransition) {
        const vt = startViewTransition.call(document, commit);
        vt.finished.finally(cleanup);
        return;
      }
    } catch {
      // fall through to instant switch
    }
  }
  commit();
  cleanup();
}

const initialTheme = getInitialTheme();
const initialAppearance = getInitialAppearance();

// Immediately apply theme + skin on script load (cold boot: no animation to avoid flicker)
if (typeof document !== "undefined") {
  applyAppearanceToDOM(
    initialTheme,
    initialAppearance.skin,
    initialAppearance.customTheme,
    initialAppearance.wallpaper,
    false,
    false,
  );
}

function revokeIfBlobUrl(url: string | null) {
  if (url && url.startsWith("blob:") && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

interface ThemeState {
  theme: ThemeId;
  skin: ThemeSkinId;
  customTheme: CustomThemeConfig;
  wallpaper: WallpaperConfig;
  wallpaperUrl: string | null;
  wallpaperHydrated: boolean;
  setTheme: (theme: ThemeId) => void;
  setSkin: (skin: ThemeSkinId) => void;
  updateCustomTheme: (patch: Partial<Omit<CustomThemeConfig, "savedPresets">>) => void;
  saveCustomPreset: (name: string) => SavedCustomThemePreset | null;
  applyCustomPreset: (id: string) => void;
  deleteCustomPreset: (id: string) => void;
  resetCustomTheme: () => void;
  setWallpaperImage: (file: File) => Promise<void>;
  updateWallpaper: (patch: Partial<Omit<WallpaperConfig, "hasImage" | "imageName">>) => void;
  clearWallpaper: () => Promise<void>;
  initTheme: () => void;
}

export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: initialTheme,
  skin: initialAppearance.skin,
  customTheme: initialAppearance.customTheme,
  wallpaper: initialAppearance.wallpaper,
  wallpaperUrl: null,
  wallpaperHydrated: false,

  setTheme: (newTheme: ThemeId) => {
    if (!THEMES[newTheme]) return;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(THEME_STORAGE_KEY, newTheme);
      }
    } catch {
      // ignore
    }
    const { skin, customTheme, wallpaper, wallpaperUrl } = get();
    applyAppearanceToDOM(newTheme, skin, customTheme, wallpaper, Boolean(wallpaperUrl), true);
    set({ theme: newTheme });
  },

  setSkin: (newSkin: ThemeSkinId) => {
    if (!isValidSkin(newSkin)) return;
    const { theme, customTheme, wallpaper, wallpaperUrl } = get();
    persistAppearance({ skin: newSkin, customTheme, wallpaper });
    applyAppearanceToDOM(theme, newSkin, customTheme, wallpaper, Boolean(wallpaperUrl), true);
    set({ skin: newSkin });
  },

  updateCustomTheme: (patch) => {
    const { theme, customTheme, wallpaper, wallpaperUrl } = get();
    const nextCustom: CustomThemeConfig = {
      ...customTheme,
      accentHex:
        patch.accentHex !== undefined
          ? normalizeHex(patch.accentHex, customTheme.accentHex)
          : customTheme.accentHex,
      surfaceHex:
        patch.surfaceHex !== undefined
          ? patch.surfaceHex
            ? normalizeHex(patch.surfaceHex)
            : null
          : customTheme.surfaceHex,
      tintStrength:
        patch.tintStrength !== undefined
          ? clamp(patch.tintStrength, 0, 100)
          : customTheme.tintStrength,
      activePresetId:
        patch.activePresetId !== undefined ? patch.activePresetId : null,
    };
    const nextSkin: ThemeSkinId = "custom";
    persistAppearance({ skin: nextSkin, customTheme: nextCustom, wallpaper });
    applyAppearanceToDOM(theme, nextSkin, nextCustom, wallpaper, Boolean(wallpaperUrl), false);
    set({ skin: nextSkin, customTheme: nextCustom });
  },

  saveCustomPreset: (name: string) => {
    const trimmed = name.trim().slice(0, 24);
    if (!trimmed) return null;
    const { theme, customTheme, wallpaper, wallpaperUrl } = get();
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const preset: SavedCustomThemePreset = {
      id,
      name: trimmed,
      accentHex: customTheme.accentHex,
      surfaceHex: customTheme.surfaceHex,
      tintStrength: customTheme.tintStrength,
    };
    const nextCustom: CustomThemeConfig = {
      ...customTheme,
      activePresetId: id,
      savedPresets: [preset, ...customTheme.savedPresets].slice(0, 12),
    };
    persistAppearance({ skin: "custom", customTheme: nextCustom, wallpaper });
    applyAppearanceToDOM(theme, "custom", nextCustom, wallpaper, Boolean(wallpaperUrl), false);
    set({ skin: "custom", customTheme: nextCustom });
    return preset;
  },

  applyCustomPreset: (id: string) => {
    const { theme, customTheme, wallpaper, wallpaperUrl } = get();
    const target = customTheme.savedPresets.find((p) => p.id === id);
    if (!target) return;
    const nextCustom: CustomThemeConfig = {
      ...customTheme,
      accentHex: target.accentHex,
      surfaceHex: target.surfaceHex,
      tintStrength: target.tintStrength,
      activePresetId: target.id,
    };
    persistAppearance({ skin: "custom", customTheme: nextCustom, wallpaper });
    applyAppearanceToDOM(theme, "custom", nextCustom, wallpaper, Boolean(wallpaperUrl), true);
    set({ skin: "custom", customTheme: nextCustom });
  },

  deleteCustomPreset: (id: string) => {
    const { skin, customTheme, wallpaper } = get();
    const nextCustom: CustomThemeConfig = {
      ...customTheme,
      activePresetId: customTheme.activePresetId === id ? null : customTheme.activePresetId,
      savedPresets: customTheme.savedPresets.filter((p) => p.id !== id),
    };
    persistAppearance({ skin, customTheme: nextCustom, wallpaper });
    set({ customTheme: nextCustom });
  },

  resetCustomTheme: () => {
    const { theme, customTheme, wallpaper, wallpaperUrl } = get();
    const nextCustom: CustomThemeConfig = {
      ...DEFAULT_CUSTOM_THEME,
      savedPresets: customTheme.savedPresets,
    };
    persistAppearance({ skin: "autumn", customTheme: nextCustom, wallpaper });
    applyAppearanceToDOM(theme, "autumn", nextCustom, wallpaper, Boolean(wallpaperUrl), true);
    set({ skin: "autumn", customTheme: nextCustom });
  },

  setWallpaperImage: async (file: File) => {
    const url = await saveWallpaperBlob(file);
    const { theme, skin, customTheme, wallpaper, wallpaperUrl: prevUrl } = get();
    revokeIfBlobUrl(prevUrl);
    const nextWallpaper: WallpaperConfig = {
      ...wallpaper,
      enabled: true,
      hasImage: true,
      imageName: file.name || "自定义照片",
    };
    persistAppearance({ skin, customTheme, wallpaper: nextWallpaper });
    applyAppearanceToDOM(theme, skin, customTheme, nextWallpaper, true, false);
    set({ wallpaper: nextWallpaper, wallpaperUrl: url, wallpaperHydrated: true });
  },

  updateWallpaper: (patch) => {
    const { theme, skin, customTheme, wallpaper, wallpaperUrl } = get();
    const nextWallpaper: WallpaperConfig = {
      ...wallpaper,
      enabled: patch.enabled ?? wallpaper.enabled,
      opacity: patch.opacity !== undefined ? clamp(patch.opacity, 0.05, 1) : wallpaper.opacity,
      blur: patch.blur !== undefined ? clamp(patch.blur, 0, 24) : wallpaper.blur,
      surfaceOpacity:
        patch.surfaceOpacity !== undefined
          ? clamp(patch.surfaceOpacity, 0.45, 0.98)
          : wallpaper.surfaceOpacity,
      fit: patch.fit ?? wallpaper.fit,
      scope: patch.scope ?? wallpaper.scope,
    };
    persistAppearance({ skin, customTheme, wallpaper: nextWallpaper });
    applyAppearanceToDOM(theme, skin, customTheme, nextWallpaper, Boolean(wallpaperUrl), false);
    set({ wallpaper: nextWallpaper });
  },

  clearWallpaper: async () => {
    await clearWallpaperBlob();
    const { theme, skin, customTheme, wallpaper, wallpaperUrl: prevUrl } = get();
    revokeIfBlobUrl(prevUrl);
    const nextWallpaper: WallpaperConfig = {
      ...wallpaper,
      hasImage: false,
      imageName: null,
    };
    persistAppearance({ skin, customTheme, wallpaper: nextWallpaper });
    applyAppearanceToDOM(theme, skin, customTheme, nextWallpaper, false, false);
    set({ wallpaper: nextWallpaper, wallpaperUrl: null, wallpaperHydrated: true });
  },

  initTheme: () => {
    const { theme, skin, customTheme, wallpaper, wallpaperUrl, wallpaperHydrated } = get();
    applyAppearanceToDOM(theme, skin, customTheme, wallpaper, Boolean(wallpaperUrl), false);

    if (!wallpaperHydrated && wallpaper.hasImage && typeof window !== "undefined") {
      set({ wallpaperHydrated: true });
      void loadWallpaperUrl().then((loadedUrl) => {
        const current = get();
        if (!loadedUrl) {
          if (current.wallpaper.hasImage) {
            const cleaned: WallpaperConfig = { ...current.wallpaper, hasImage: false, imageName: null };
            persistAppearance({ skin: current.skin, customTheme: current.customTheme, wallpaper: cleaned });
            syncWallpaperAttributes(cleaned, false);
            set({ wallpaper: cleaned, wallpaperUrl: null });
          }
          return;
        }
        revokeIfBlobUrl(current.wallpaperUrl);
        syncWallpaperAttributes(current.wallpaper, true);
        set({ wallpaperUrl: loadedUrl });
      });
    }
  },
}));
