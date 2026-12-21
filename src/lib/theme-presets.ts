/**
 * Dual-mode built-in theme families (each paired with Light & Dark palettes)
 * plus a WCAG-safe custom theme token generator.
 *
 * All color tokens emit bare HSL channel tuples (`H S% L%`) so Tailwind v4's
 * `@theme inline` (`hsl(var(--primary))` / `bg-primary/50`) and runtime
 * alpha modifiers keep working seamlessly without literal hex leaks in TSX.
 */

export type BaseThemeMode = "dark" | "oled" | "dim" | "light";

export type BuiltinThemeSkinId =
  | "autumn"
  | "paper"
  | "forest"
  | "ocean"
  | "sakura"
  | "amethyst";

export type ThemeSkinId = BuiltinThemeSkinId | "custom";

export interface SavedCustomThemePreset {
  readonly id: string;
  readonly name: string;
  readonly accentHex: string;
  readonly surfaceHex: string | null;
  readonly tintStrength: number;
}

export interface CustomThemeConfig {
  readonly accentHex: string;
  readonly surfaceHex: string | null;
  readonly tintStrength: number;
  readonly activePresetId: string | null;
  readonly savedPresets: readonly SavedCustomThemePreset[];
}

export interface WallpaperConfig {
  readonly enabled: boolean;
  readonly hasImage: boolean;
  readonly imageName: string | null;
  /** Image layer opacity: 0.05..1.0 */
  readonly opacity: number;
  /** Image blur in px: 0..24 */
  readonly blur: number;
  /** Chrome/card surface opacity over wallpaper: 0.45..0.98 */
  readonly surfaceOpacity: number;
  readonly fit: "cover" | "contain";
  readonly scope: "window" | "chat";
}

export interface SkinPreviewSwatches {
  readonly bg: string;
  readonly card: string;
  readonly accent: string;
  readonly fg: string;
}

export interface BuiltinThemeSkinMeta {
  readonly id: BuiltinThemeSkinId;
  readonly name: string;
  readonly englishName: string;
  readonly description: string;
  readonly accentHex: string;
  readonly lightHue: number;
  readonly darkHue: number;
  /** Background tint saturation % in light/dark modes (0 for neutral). */
  readonly lightTint: number;
  readonly darkTint: number;
  readonly lightPreview: SkinPreviewSwatches;
  readonly darkPreview: SkinPreviewSwatches;
}

export interface QuickAccentSwatch {
  readonly name: string;
  readonly hex: string;
}

export const QUICK_ACCENT_SWATCHES: readonly QuickAccentSwatch[] = [
  { name: "琥珀金", hex: "#e59400" },
  { name: "朱砂橙", hex: "#e05a3a" },
  { name: "翡翠绿", hex: "#1f9d6e" },
  { name: "晴空蓝", hex: "#2563eb" },
  { name: "极光青", hex: "#0891b2" },
  { name: "绯樱粉", hex: "#db4b7b" },
  { name: "紫罗兰", hex: "#7c5cff" },
  { name: "石墨灰", hex: "#52525b" },
];

export const BUILTIN_THEME_SKINS: readonly BuiltinThemeSkinMeta[] = [
  {
    id: "autumn",
    name: "秋水默认",
    englishName: "Autumn",
    description: "中性极简灰阶 + 琥珀焦点，深浅分明",
    accentHex: "#f59e0b",
    lightHue: 0,
    darkHue: 0,
    lightTint: 0,
    darkTint: 0,
    lightPreview: { bg: "#fcfcfc", card: "#ffffff", accent: "#171717", fg: "#111111" },
    darkPreview: { bg: "#121212", card: "#1a1a1a", accent: "#f59e0b", fg: "#f5f5f5" },
  },
  {
    id: "paper",
    name: "砚墨书斋",
    englishName: "Warm Paper",
    description: "温润宣纸米白 / 沉稳胡桃木炭 + 朱砂暖橙",
    accentHex: "#d95d39",
    lightHue: 36,
    darkHue: 28,
    lightTint: 28,
    darkTint: 16,
    lightPreview: { bg: "#f7f3eb", card: "#fdfbf6", accent: "#c74e2c", fg: "#2a231c" },
    darkPreview: { bg: "#171411", card: "#201c17", accent: "#e57a55", fg: "#f3ece2" },
  },
  {
    id: "forest",
    name: "苍苔松影",
    englishName: "Moss Forest",
    description: "晨雾青绿 / 深夜松林墨绿 + 翡翠嫩芽",
    accentHex: "#1d9a6c",
    lightHue: 150,
    darkHue: 158,
    lightTint: 22,
    darkTint: 20,
    lightPreview: { bg: "#f2f8f4", card: "#fafdfb", accent: "#17825a", fg: "#16261f" },
    darkPreview: { bg: "#0f1714", card: "#15211c", accent: "#3bc48d", fg: "#eaf4ef" },
  },
  {
    id: "ocean",
    name: "沧海靛蓝",
    englishName: "Deep Ocean",
    description: "晴空冰蓝 / 深海午夜蓝 + 极光蔚蓝",
    accentHex: "#2563eb",
    lightHue: 214,
    darkHue: 222,
    lightTint: 32,
    darkTint: 26,
    lightPreview: { bg: "#f2f6fc", card: "#fafcff", accent: "#1d56d8", fg: "#131c2e" },
    darkPreview: { bg: "#0e1420", card: "#151e2f", accent: "#5ea2ff", fg: "#eef3fb" },
  },
  {
    id: "sakura",
    name: "樱岚晚霞",
    englishName: "Sakura Dusk",
    description: "淡樱粉雾 / 暮紫夜樱 + 绯樱玫瑰",
    accentHex: "#d94b7a",
    lightHue: 344,
    darkHue: 334,
    lightTint: 32,
    darkTint: 18,
    lightPreview: { bg: "#fbf3f6", card: "#fffafc", accent: "#c73968", fg: "#2b1620" },
    darkPreview: { bg: "#181116", card: "#231920", accent: "#f0759f", fg: "#f9eef2" },
  },
  {
    id: "amethyst",
    name: "霓虹紫晶",
    englishName: "Amethyst",
    description: "薰衣草浅雾 / 赛博暗紫 + 电光紫罗兰",
    accentHex: "#7c5cff",
    lightHue: 264,
    darkHue: 262,
    lightTint: 30,
    darkTint: 24,
    lightPreview: { bg: "#f5f2fc", card: "#fbfaff", accent: "#6743f0", fg: "#1d1630" },
    darkPreview: { bg: "#12101d", card: "#1b172b", accent: "#a188ff", fg: "#f2effc" },
  },
];

export const BUILTIN_THEME_SKIN_MAP: Readonly<Record<BuiltinThemeSkinId, BuiltinThemeSkinMeta>> =
  Object.fromEntries(BUILTIN_THEME_SKINS.map((s) => [s.id, s])) as Record<
    BuiltinThemeSkinId,
    BuiltinThemeSkinMeta
  >;

export const DEFAULT_CUSTOM_THEME: CustomThemeConfig = {
  accentHex: "#2563eb",
  surfaceHex: null,
  tintStrength: 36,
  activePresetId: null,
  savedPresets: [],
};

export const DEFAULT_WALLPAPER_CONFIG: WallpaperConfig = {
  enabled: true,
  hasImage: false,
  imageName: null,
  opacity: 0.36,
  blur: 2,
  surfaceOpacity: 0.82,
  fit: "cover",
  scope: "window",
};

export interface HslColor {
  readonly h: number;
  readonly s: number;
  readonly l: number;
}

export function normalizeHex(input: string, fallback = "#2563eb"): string {
  const trimmed = input.trim();
  const short = /^#?([0-9a-fA-F]{3})$/.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].split("");
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  const full = /^#?([0-9a-fA-F]{6})$/.exec(trimmed);
  if (full) {
    return `#${full[1].toLowerCase()}`;
  }
  return fallback;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const norm = normalizeHex(hex);
  const num = parseInt(norm.slice(1), 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

export function hexToHsl(hex: string): HslColor {
  const { r: r255, g: g255, b: b255 } = hexToRgb(hex);
  const r = r255 / 255;
  const g = g255 / 255;
  const b = b255 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) {
    return { h: 0, s: 0, l: Math.round(l * 1000) / 10 };
  }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return {
    h: Math.round(h * 10) / 10,
    s: Math.round(s * 1000) / 10,
    l: Math.round(l * 1000) / 10,
  };
}

export function hslToHex(h: number, s: number, l: number): string {
  const sNorm = Math.max(0, Math.min(100, s)) / 100;
  const lNorm = Math.max(0, Math.min(100, l)) / 100;
  const hNorm = ((h % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * lNorm - 1)) * sNorm;
  const x = c * (1 - Math.abs(((hNorm / 60) % 2) - 1));
  const m = lNorm - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hNorm < 60) [r1, g1, b1] = [c, x, 0];
  else if (hNorm < 120) [r1, g1, b1] = [x, c, 0];
  else if (hNorm < 180) [r1, g1, b1] = [0, c, x];
  else if (hNorm < 240) [r1, g1, b1] = [0, x, c];
  else if (hNorm < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  const toHex = (v: number) =>
    Math.round(Math.max(0, Math.min(255, (v + m) * 255)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r1)}${toHex(g1)}${toHex(b1)}`;
}

/** WCAG 2.1 relative luminance for `#rrggbb`. */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG 2.1 contrast ratio between two `#rrggbb` colors. */
export function contrastRatio(hexA: string, hexB: string): number {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function fmtHsl(h: number, s: number, l: number): string {
  const hh = Math.round(((h % 360) + 360) % 360);
  const ss = Math.round(Math.max(0, Math.min(100, s)) * 10) / 10;
  const ll = Math.round(Math.max(0, Math.min(100, l)) * 10) / 10;
  return `${hh} ${ss}% ${ll}%`;
}

export const MANAGED_THEME_CSS_VARS = [
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--border",
  "--input",
  "--ring",
  "--signal",
  "--sidebar",
  "--titlebar-bg",
  "--titlebar-border",
  "--page",
  "--canvas",
  "--surface",
  "--inset",
  "--hover",
  "--hover-2",
  "--ink",
  "--ink-2",
  "--ink-3",
  "--line",
  "--line-strong",
  "--line-soft",
  "--field",
  "--accent-ink",
  "--accent-tint",
] as const;

export type ManagedThemeCssVar = (typeof MANAGED_THEME_CSS_VARS)[number];

export interface DerivedThemeResolution {
  /** Empty for the default `autumn` skin so base `[data-theme]` CSS rules remain untouched. */
  readonly cssVars: Readonly<Partial<Record<ManagedThemeCssVar, string>>>;
  readonly overlayColor: string;
  readonly overlaySymbolColor: string;
  readonly preview: SkinPreviewSwatches;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function buildPaletteForMode(
  mode: BaseThemeMode,
  surfaceHue: number,
  surfaceSat: number,
  accentHsl: HslColor,
): DerivedThemeResolution {
  const isLight = mode === "light";

  if (isLight) {
    const bgL = 97.2;
    const cardL = 99.4;
    const popL = 99.6;
    const sidebarL = 95.8;
    const secL = 91.5;
    const mutedL = 94.2;
    const accentBgL = 90.8;
    const borderL = 86.5;
    const inputL = 82.0;

    // Ensure strong contrast for primary button in light mode (darkened accent).
    const primSat = clamp(accentHsl.s, 20, 82);
    let primL = clamp(accentHsl.l, 26, 44);
    let primaryHex = hslToHex(accentHsl.h, primSat, primL);
    // Guarantee >= 4.6:1 against white text (or flip fg to dark if very light/neutral).
    while (primL > 22 && contrastRatio(primaryHex, "#ffffff") < 4.7) {
      primL -= 2;
      primaryHex = hslToHex(accentHsl.h, primSat, primL);
    }
    const fgOnPrimary =
      contrastRatio(primaryHex, "#ffffff") >= contrastRatio(primaryHex, "#111111")
        ? "0 0% 100%"
        : fmtHsl(surfaceHue, Math.min(surfaceSat, 18), 9);

    const fgStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.7, 22), 11);
    const mutedFgStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.45, 16), 36);
    const bgStr = fmtHsl(surfaceHue, surfaceSat, bgL);
    const cardStr = fmtHsl(surfaceHue, Math.max(0, surfaceSat * 0.55), cardL);
    const popStr = fmtHsl(surfaceHue, Math.max(0, surfaceSat * 0.45), popL);
    const sidebarStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 1.05, 36), sidebarL);
    const secStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.85, 28), secL);
    const mutedStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.75, 26), mutedL);
    const accentSurfaceStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.95, 32), accentBgL);
    const borderStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.7, 24), borderL);
    const inputStr = fmtHsl(surfaceHue, Math.min(surfaceSat * 0.65, 22), inputL);
    const primaryStr = fmtHsl(accentHsl.h, primSat, primL);
    const signalStr = fmtHsl(accentHsl.h, clamp(accentHsl.s, 30, 88), clamp(primL, 28, 42));

    const overlayColor = hslToHex(surfaceHue, Math.min(surfaceSat * 1.05, 36), sidebarL);
    const overlaySymbolColor = hslToHex(surfaceHue, Math.min(surfaceSat * 0.5, 16), 34);

    return {
      cssVars: {
        "--background": bgStr,
        "--foreground": fgStr,
        "--card": cardStr,
        "--card-foreground": fgStr,
        "--popover": popStr,
        "--popover-foreground": fgStr,
        "--primary": primaryStr,
        "--primary-foreground": fgOnPrimary,
        "--secondary": secStr,
        "--secondary-foreground": fgStr,
        "--muted": mutedStr,
        "--muted-foreground": mutedFgStr,
        "--accent": accentSurfaceStr,
        "--accent-foreground": fgStr,
        "--border": borderStr,
        "--input": inputStr,
        "--ring": signalStr,
        "--signal": signalStr,
        "--sidebar": sidebarStr,
        "--titlebar-bg": sidebarStr,
        "--titlebar-border": borderStr,
        "--page": `hsl(${bgStr})`,
        "--canvas": `hsl(${mutedStr})`,
        "--surface": `hsl(${cardStr})`,
        "--inset": `hsl(${sidebarStr})`,
        "--hover": `hsl(${accentSurfaceStr})`,
        "--hover-2": `hsl(${borderStr})`,
        "--ink": `hsl(${fgStr})`,
        "--ink-2": `hsl(${mutedFgStr})`,
        "--ink-3": `hsl(${fmtHsl(surfaceHue, Math.min(surfaceSat * 0.35, 14), 52)})`,
        "--line": `hsl(${borderStr})`,
        "--line-strong": `hsl(${inputStr})`,
        "--line-soft": `hsl(${mutedStr})`,
        "--field": `hsl(${mutedStr})`,
        "--accent-ink": `hsl(${primaryStr})`,
        "--accent-tint": `hsl(${accentHsl.h} ${primSat}% ${primL}% / 0.14)`,
      },
      overlayColor,
      overlaySymbolColor,
      preview: {
        bg: hslToHex(surfaceHue, surfaceSat, bgL),
        card: hslToHex(surfaceHue, Math.max(0, surfaceSat * 0.55), cardL),
        accent: primaryHex,
        fg: hslToHex(surfaceHue, Math.min(surfaceSat * 0.7, 22), 11),
      },
    };
  }

  // Dark family: `dark`, `oled`, `dim`
  const bgL = mode === "oled" ? 2.2 : mode === "dim" ? 14.5 : 8.2;
  const cardL = mode === "oled" ? 5.2 : mode === "dim" ? 17.5 : 11.2;
  const popL = mode === "oled" ? 7.2 : mode === "dim" ? 19.5 : 13.0;
  const sidebarL = mode === "oled" ? 3.5 : mode === "dim" ? 12.8 : 9.6;
  const secL = mode === "oled" ? 12.0 : mode === "dim" ? 22.0 : 16.0;
  const mutedL = mode === "oled" ? 10.2 : mode === "dim" ? 20.0 : 14.2;
  const accentBgL = mode === "oled" ? 14.5 : mode === "dim" ? 24.5 : 18.5;
  const borderL = mode === "oled" ? 15.0 : mode === "dim" ? 25.0 : 19.2;
  const inputL = mode === "oled" ? 20.0 : mode === "dim" ? 29.5 : 23.5;

  const darkSat = mode === "oled" ? surfaceSat * 0.65 : surfaceSat;
  const primSat = clamp(accentHsl.s, 24, 88);
  let primL = clamp(accentHsl.l, 56, 72);
  let primaryHex = hslToHex(accentHsl.h, primSat, primL);
  const darkBgHex = hslToHex(surfaceHue, darkSat, bgL);
  while (primL < 78 && contrastRatio(primaryHex, darkBgHex) < 4.8) {
    primL += 2;
    primaryHex = hslToHex(accentHsl.h, primSat, primL);
  }
  const fgOnPrimary =
    contrastRatio(primaryHex, "#0b0b0c") >= contrastRatio(primaryHex, "#ffffff")
      ? fmtHsl(surfaceHue, Math.min(darkSat, 18), 7)
      : "0 0% 100%";

  const fgStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.35, 14), 95);
  const mutedFgStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.45, 16), 67);
  const bgStr = fmtHsl(surfaceHue, darkSat, bgL);
  const cardStr = fmtHsl(surfaceHue, Math.min(darkSat * 1.05, 34), cardL);
  const popStr = fmtHsl(surfaceHue, Math.min(darkSat * 1.05, 34), popL);
  const sidebarStr = fmtHsl(surfaceHue, Math.min(darkSat * 1.05, 34), sidebarL);
  const secStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.9, 28), secL);
  const mutedStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.85, 26), mutedL);
  const accentSurfaceStr = fmtHsl(surfaceHue, Math.min(darkSat * 1.0, 32), accentBgL);
  const borderStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.8, 24), borderL);
  const inputStr = fmtHsl(surfaceHue, Math.min(darkSat * 0.75, 24), inputL);
  const primaryStr = fmtHsl(accentHsl.h, primSat, primL);
  const signalStr = primaryStr;

  const overlayColor = hslToHex(surfaceHue, Math.min(darkSat * 1.05, 34), sidebarL);
  const overlaySymbolColor = hslToHex(surfaceHue, Math.min(darkSat * 0.35, 14), 72);

  return {
    cssVars: {
      "--background": bgStr,
      "--foreground": fgStr,
      "--card": cardStr,
      "--card-foreground": fgStr,
      "--popover": popStr,
      "--popover-foreground": fgStr,
      "--primary": primaryStr,
      "--primary-foreground": fgOnPrimary,
      "--secondary": secStr,
      "--secondary-foreground": fgStr,
      "--muted": mutedStr,
      "--muted-foreground": mutedFgStr,
      "--accent": accentSurfaceStr,
      "--accent-foreground": fmtHsl(surfaceHue, Math.min(darkSat * 0.3, 12), 98),
      "--border": borderStr,
      "--input": inputStr,
      "--ring": signalStr,
      "--signal": signalStr,
      "--sidebar": sidebarStr,
      "--titlebar-bg": sidebarStr,
      "--titlebar-border": borderStr,
      "--page": `hsl(${bgStr})`,
      "--canvas": `hsl(${sidebarStr})`,
      "--surface": `hsl(${cardStr})`,
      "--inset": `hsl(${mutedStr})`,
      "--hover": `hsl(${accentSurfaceStr})`,
      "--hover-2": `hsl(${fmtHsl(surfaceHue, Math.min(darkSat * 0.9, 28), accentBgL + 4)})`,
      "--ink": `hsl(${fgStr})`,
      "--ink-2": `hsl(${mutedFgStr})`,
      "--ink-3": `hsl(${fmtHsl(surfaceHue, Math.min(darkSat * 0.4, 14), 52)})`,
      "--line": `hsl(${borderStr})`,
      "--line-strong": `hsl(${inputStr})`,
      "--line-soft": `hsl(${mutedStr})`,
      "--field": `hsl(${secStr})`,
      "--accent-ink": `hsl(${primaryStr})`,
      "--accent-tint": `hsl(${accentHsl.h} ${primSat}% ${primL}% / 0.18)`,
    },
    overlayColor,
    overlaySymbolColor,
    preview: {
      bg: darkBgHex,
      card: hslToHex(surfaceHue, Math.min(darkSat * 1.05, 34), cardL),
      accent: primaryHex,
      fg: hslToHex(surfaceHue, Math.min(darkSat * 0.35, 14), 95),
    },
  };
}

/**
 * Derives semantic CSS variable overrides for the active `(mode, skin, custom)` pair.
 * Built-in `"autumn"` returns `{ cssVars: {} }` so the default `[data-theme]` rules
 * in `src/index.css` stay pixel-identical with zero inline overrides.
 */
export function deriveThemeTokens(
  mode: BaseThemeMode,
  skin: ThemeSkinId,
  custom: CustomThemeConfig,
): DerivedThemeResolution {
  if (skin === "autumn") {
    const fallbackOverlay =
      mode === "light"
        ? { overlayColor: "#fcfcfc", overlaySymbolColor: "#525252" }
        : mode === "oled"
          ? { overlayColor: "#080808", overlaySymbolColor: "#a5a5a5" }
          : mode === "dim"
            ? { overlayColor: "#202020", overlaySymbolColor: "#b0b0b0" }
            : { overlayColor: "#171717", overlaySymbolColor: "#a5a5a5" };
    const meta = BUILTIN_THEME_SKIN_MAP.autumn;
    return {
      cssVars: {},
      ...fallbackOverlay,
      preview: mode === "light" ? meta.lightPreview : meta.darkPreview,
    };
  }

  if (skin === "custom") {
    const accentHsl = hexToHsl(custom.accentHex);
    const surfaceSource = custom.surfaceHex ? hexToHsl(custom.surfaceHex) : accentHsl;
    const strength = clamp(custom.tintStrength, 0, 100) / 100;
    const maxSat = mode === "light" ? 38 : 30;
    const surfaceSat = Math.round(strength * maxSat * 10) / 10;
    return buildPaletteForMode(mode, surfaceSource.h, surfaceSat, accentHsl);
  }

  const meta = BUILTIN_THEME_SKIN_MAP[skin] ?? BUILTIN_THEME_SKIN_MAP.autumn;
  const accentHsl = hexToHsl(meta.accentHex);
  const surfaceHue = mode === "light" ? meta.lightHue : meta.darkHue;
  const surfaceSat = mode === "light" ? meta.lightTint : meta.darkTint;
  return buildPaletteForMode(mode, surfaceHue, surfaceSat, accentHsl);
}
