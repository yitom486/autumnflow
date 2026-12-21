import React, { useRef, useState } from "react";
import {
  Check,
  CloudMoon,
  Image as ImageIcon,
  Moon,
  MoonStar,
  Palette,
  Plus,
  RotateCcw,
  Sun,
  Trash2,
  Upload,
} from "lucide-react";
import { InlineSlider } from "@/components/motion/range-slider-inline";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  BUILTIN_THEME_SKINS,
  QUICK_ACCENT_SWATCHES,
  deriveThemeTokens,
  type BuiltinThemeSkinMeta,
} from "@/lib/theme-presets";
import { THEMES, useThemeStore, type ThemeId } from "@/stores/useThemeStore";
import { cn } from "@/lib/utils";

const MODE_OPTIONS: readonly { id: ThemeId; label: string; icon: React.ReactNode }[] = [
  { id: "dark", label: "深色", icon: <Moon className="h-3.5 w-3.5" /> },
  { id: "oled", label: "纯黑", icon: <MoonStar className="h-3.5 w-3.5" /> },
  { id: "dim", label: "暗灰", icon: <CloudMoon className="h-3.5 w-3.5" /> },
  { id: "light", label: "浅色", icon: <Sun className="h-3.5 w-3.5" /> },
];

const SkinPreviewCard: React.FC<{
  meta: BuiltinThemeSkinMeta;
  active: boolean;
  isLightMode: boolean;
  onSelect: () => void;
}> = ({ meta, active, isLightMode, onSelect }) => {
  const activePalette = isLightMode ? meta.lightPreview : meta.darkPreview;
  const pairedPalette = isLightMode ? meta.darkPreview : meta.lightPreview;

  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      data-testid={`theme-skin-${meta.id}`}
      className={cn(
        "group relative flex flex-col rounded-lg border p-2.5 text-left transition-all cursor-pointer",
        active
          ? "border-primary bg-accent/60 ring-1 ring-primary/40"
          : "border-border bg-card/60 hover:border-border/90 hover:bg-accent/35",
      )}
    >
      {/* Dual light/dark split preview strip */}
      <div className="mb-2 flex h-10 w-full overflow-hidden rounded-md border border-border/70">
        <div
          className="flex flex-1 flex-col justify-between p-1.5"
          style={{ backgroundColor: activePalette.bg }}
        >
          <div className="flex items-center gap-1">
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: activePalette.accent }}
            />
            <span
              className="h-1.5 w-7 rounded-full opacity-75"
              style={{ backgroundColor: activePalette.fg }}
            />
          </div>
          <div
            className="h-2.5 w-full rounded-[3px]"
            style={{ backgroundColor: activePalette.card }}
          />
        </div>
        <div
          className="flex w-7 shrink-0 flex-col items-center justify-center gap-1 border-l border-border/40"
          style={{ backgroundColor: pairedPalette.bg }}
          title={isLightMode ? "对应深色版" : "对应浅色版"}
        >
          <span
            className="h-2 w-2 rounded-full"
            style={{ backgroundColor: pairedPalette.accent }}
          />
          <span
            className="h-1 w-3 rounded-full opacity-60"
            style={{ backgroundColor: pairedPalette.fg }}
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-1">
        <span className="text-xs font-semibold text-foreground truncate">{meta.name}</span>
        {active ? (
          <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
        ) : (
          <span className="text-[10px] font-mono text-muted-foreground/80">明/暗</span>
        )}
      </div>
      <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground line-clamp-1">
        {meta.description}
      </p>
    </button>
  );
};

export const AppearancePanel: React.FC = () => {
  const theme = useThemeStore((s) => s.theme);
  const skin = useThemeStore((s) => s.skin);
  const customTheme = useThemeStore((s) => s.customTheme);
  const wallpaper = useThemeStore((s) => s.wallpaper);
  const wallpaperUrl = useThemeStore((s) => s.wallpaperUrl);

  const setTheme = useThemeStore((s) => s.setTheme);
  const setSkin = useThemeStore((s) => s.setSkin);
  const updateCustomTheme = useThemeStore((s) => s.updateCustomTheme);
  const saveCustomPreset = useThemeStore((s) => s.saveCustomPreset);
  const applyCustomPreset = useThemeStore((s) => s.applyCustomPreset);
  const deleteCustomPreset = useThemeStore((s) => s.deleteCustomPreset);
  const resetCustomTheme = useThemeStore((s) => s.resetCustomTheme);
  const setWallpaperImage = useThemeStore((s) => s.setWallpaperImage);
  const updateWallpaper = useThemeStore((s) => s.updateWallpaper);
  const clearWallpaper = useThemeStore((s) => s.clearWallpaper);

  const [presetName, setPresetName] = useState("");
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isLightMode = !THEMES[theme]?.isDark;
  const customPreviewLight = deriveThemeTokens("light", "custom", customTheme).preview;
  const customPreviewDark = deriveThemeTokens("dark", "custom", customTheme).preview;

  const handleFilePicked = async (file: File | null | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setUploadError("请选择图片文件（PNG / JPG / WebP / GIF）。");
      return;
    }
    setUploadError(null);
    setUploadBusy(true);
    try {
      await setWallpaperImage(file);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : "加载照片失败，请重试。");
    } finally {
      setUploadBusy(false);
    }
  };

  const handleSavePreset = () => {
    const trimmed = presetName.trim();
    if (!trimmed) return;
    saveCustomPreset(trimmed);
    setPresetName("");
  };

  return (
    <div className="space-y-6 pb-2">
      {/* 1. Luminance Mode (Light / Dark / OLED / Dim) */}
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-foreground">明暗模式</h3>
            <p className="text-xs text-muted-foreground">
              每套内置与自定义主题均自动适配深色与浅色两套配色。
            </p>
          </div>
        </div>
        <div className="grid grid-cols-4 gap-1.5 rounded-lg border border-border bg-muted/40 p-1">
          {MODE_OPTIONS.map((opt) => {
            const active = theme === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setTheme(opt.id)}
                aria-pressed={active}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition-colors cursor-pointer",
                  active
                    ? "bg-background text-foreground shadow-xs ring-1 ring-border"
                    : "text-muted-foreground hover:text-foreground hover:bg-background/60",
                )}
              >
                {opt.icon}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. Built-in Dual-Mode Theme Skins */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-foreground">内置主题套装</h3>
            <p className="text-xs text-muted-foreground">
              6 套双明暗主题，左侧为当前明暗效果，右侧为同套相反明暗预览。
            </p>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          {BUILTIN_THEME_SKINS.map((meta) => (
            <SkinPreviewCard
              key={meta.id}
              meta={meta}
              active={skin === meta.id}
              isLightMode={isLightMode}
              onSelect={() => setSkin(meta.id)}
            />
          ))}
        </div>
      </section>

      {/* 3. Custom Theme Studio */}
      <section className="space-y-3 rounded-xl border border-border bg-card/50 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Palette className="h-4 w-4 text-primary shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-foreground">自定义配色</h3>
              <p className="text-xs text-muted-foreground">
                自由设定主强调色与背景基调，自动保证深浅双模式高对比可读性。
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <div
              className="flex h-6 overflow-hidden rounded-md border border-border"
              title="自定义配色明暗实时预览"
            >
              <span
                className="flex w-6 items-center justify-center"
                style={{ backgroundColor: customPreviewDark.bg }}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: customPreviewDark.accent }}
                />
              </span>
              <span
                className="flex w-6 items-center justify-center border-l border-border/50"
                style={{ backgroundColor: customPreviewLight.bg }}
              >
                <span
                  className="h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: customPreviewLight.accent }}
                />
              </span>
            </div>
            {skin === "custom" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={resetCustomTheme}
                className="h-7 px-2 text-xs"
              >
                <RotateCcw className="h-3 w-3" />
                恢复默认
              </Button>
            )}
          </div>
        </div>

        {/* Accent color picker + quick swatches */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">主强调色</label>
            <div className="flex items-center gap-1.5">
              {QUICK_ACCENT_SWATCHES.map((swatch) => {
                const selected =
                  skin === "custom" && customTheme.accentHex.toLowerCase() === swatch.hex.toLowerCase();
                return (
                  <button
                    key={swatch.hex}
                    type="button"
                    title={swatch.name}
                    aria-label={`选择强调色 ${swatch.name}`}
                    onClick={() => updateCustomTheme({ accentHex: swatch.hex })}
                    className={cn(
                      "h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110",
                      selected ? "ring-2 ring-ring ring-offset-1 ring-offset-background" : "border-border/70",
                    )}
                    style={{ backgroundColor: swatch.hex }}
                  />
                );
              })}
              <label
                className="relative ml-1 inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-1.5 text-[11px] font-mono text-muted-foreground hover:text-foreground cursor-pointer"
                title="自定义取色器"
              >
                <input
                  type="color"
                  aria-label="自定义主强调色"
                  value={customTheme.accentHex}
                  onChange={(e) => updateCustomTheme({ accentHex: e.target.value })}
                  className="h-3.5 w-3.5 cursor-pointer border-0 bg-transparent p-0"
                />
                <span>{customTheme.accentHex}</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">背景基调色（可选）</label>
            <div className="flex items-center gap-1.5">
              <label className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-1.5 text-[11px] font-mono text-muted-foreground hover:text-foreground cursor-pointer">
                <input
                  type="color"
                  aria-label="自定义背景基调色"
                  value={customTheme.surfaceHex ?? customTheme.accentHex}
                  onChange={(e) => updateCustomTheme({ surfaceHex: e.target.value })}
                  className="h-3.5 w-3.5 cursor-pointer border-0 bg-transparent p-0"
                />
                <span>{customTheme.surfaceHex ?? "跟随强调色"}</span>
              </label>
              {customTheme.surfaceHex && (
                <button
                  type="button"
                  onClick={() => updateCustomTheme({ surfaceHex: null })}
                  className="h-6 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                >
                  跟随强调色
                </button>
              )}
            </div>
          </div>

          <InlineSlider
            label="背景氛围浓度"
            aria-label="背景氛围浓度"
            min={0}
            max={100}
            step={5}
            value={customTheme.tintStrength}
            onValueChange={(v) => updateCustomTheme({ tintStrength: v })}
            format={(v) => `${v}%`}
            formatValueText={(v) => `${v}%`}
          />
        </div>

        {/* Save & manage personal custom presets */}
        <div className="space-y-2 border-t border-border/60 pt-2.5">
          <div className="flex items-center gap-2">
            <Input
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSavePreset();
                }
              }}
              placeholder="给当前自定义配色起个名字（如：午夜薄荷）"
              className="h-8 text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!presetName.trim()}
              onClick={handleSavePreset}
              className="h-8 shrink-0 px-2.5 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              保存方案
            </Button>
          </div>
          {customTheme.savedPresets.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {customTheme.savedPresets.map((preset) => {
                const isActive = skin === "custom" && customTheme.activePresetId === preset.id;
                return (
                  <div
                    key={preset.id}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border pl-2 pr-1 py-0.5 text-xs transition-colors",
                      isActive
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background/80 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => applyCustomPreset(preset.id)}
                      className="inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <span
                        className="h-2.5 w-2.5 rounded-full border border-border/50"
                        style={{ backgroundColor: preset.accentHex }}
                      />
                      <span>{preset.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`删除自定义方案 ${preset.name}`}
                      onClick={() => deleteCustomPreset(preset.id)}
                      className="rounded-full p-0.5 text-muted-foreground hover:bg-destructive/15 hover:text-destructive cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 4. Custom Background Photo (Wallpaper) + Opacity & Glass Controls */}
      <section className="space-y-3 rounded-xl border border-border bg-card/50 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ImageIcon className="h-4 w-4 text-primary shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-foreground">背景照片与透明度</h3>
              <p className="text-xs text-muted-foreground">
                上传喜欢的本地照片作为背景，自由调节照片透明度、模糊度与面板通透感。
              </p>
            </div>
          </div>
          {wallpaper.hasImage && (
            <button
              type="button"
              role="switch"
              aria-checked={wallpaper.enabled}
              aria-label="启用背景照片"
              onClick={() => updateWallpaper({ enabled: !wallpaper.enabled })}
              className={cn(
                "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-border transition-colors cursor-pointer",
                wallpaper.enabled ? "bg-primary" : "bg-muted",
              )}
            >
              <span
                className={cn(
                  "inline-block h-3.5 w-3.5 rounded-full bg-background shadow transition-transform",
                  wallpaper.enabled ? "translate-x-[18px]" : "translate-x-[2px]",
                )}
              />
            </button>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          data-testid="wallpaper-file-input"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void handleFilePicked(file);
          }}
        />

        {/* Dropzone / active photo preview */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            void handleFilePicked(e.dataTransfer.files?.[0]);
          }}
          className={cn(
            "relative overflow-hidden rounded-lg border border-dashed p-3 transition-colors",
            dragActive ? "border-primary bg-primary/10" : "border-border bg-background/60",
          )}
        >
          {wallpaper.hasImage && wallpaperUrl ? (
            <div className="flex items-center gap-3">
              <div className="relative h-16 w-28 shrink-0 overflow-hidden rounded-md border border-border bg-background">
                <img
                  src={wallpaperUrl}
                  alt="背景照片预览"
                  className={
                    wallpaper.fit === "contain"
                      ? "h-full w-full object-contain"
                      : "h-full w-full object-cover"
                  }
                  style={{
                    opacity: wallpaper.enabled ? wallpaper.opacity : 0.25,
                    filter: wallpaper.blur > 0 ? `blur(${Math.min(8, wallpaper.blur / 2)}px)` : undefined,
                  }}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="truncate text-xs font-medium text-foreground">
                  {wallpaper.imageName || "自定义照片"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {wallpaper.enabled
                    ? `透明度 ${Math.round(wallpaper.opacity * 100)}% · 模糊 ${wallpaper.blur}px`
                    : "已暂停显示（保留本地照片）"}
                </div>
                <div className="flex items-center gap-1.5 pt-0.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={uploadBusy}
                    onClick={() => fileInputRef.current?.click()}
                    className="h-7 px-2.5 text-xs"
                  >
                    <Upload className="h-3 w-3" />
                    更换照片
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={uploadBusy}
                    onClick={() => void clearWallpaper()}
                    className="h-7 px-2.5 text-xs text-destructive hover:text-destructive"
                  >
                    <Trash2 className="h-3 w-3" />
                    移除
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <button
              type="button"
              disabled={uploadBusy}
              onClick={() => fileInputRef.current?.click()}
              className="flex w-full flex-col items-center justify-center gap-1.5 py-4 text-center cursor-pointer hover:text-foreground text-muted-foreground transition-colors"
            >
              <Upload className="h-5 w-5 text-primary/80" />
              <span className="text-xs font-medium text-foreground">
                {uploadBusy ? "正在处理照片…" : "点击选择或拖拽一张照片到这里"}
              </span>
              <span className="text-[11px] text-muted-foreground">
                支持 PNG / JPG / WebP / GIF · 仅保存在本机浏览器数据库，不上传云端
              </span>
            </button>
          )}
        </div>

        {uploadError && (
          <p role="alert" className="text-xs text-destructive">
            {uploadError}
          </p>
        )}

        {/* Sliders & placement controls */}
        <div className={cn("space-y-2.5", !wallpaper.hasImage && "opacity-60")}>
          <InlineSlider
            label="照片透明度"
            aria-label="照片透明度"
            min={5}
            max={100}
            step={1}
            disabled={!wallpaper.hasImage}
            value={Math.round(wallpaper.opacity * 100)}
            onValueChange={(v) => updateWallpaper({ opacity: v / 100 })}
            format={(v) => `${v}%`}
            formatValueText={(v) => `${v}%`}
          />
          <InlineSlider
            label="背景模糊度"
            aria-label="背景模糊度"
            min={0}
            max={24}
            step={1}
            disabled={!wallpaper.hasImage}
            value={wallpaper.blur}
            onValueChange={(v) => updateWallpaper({ blur: v })}
            format={(v) => `${v} px`}
            formatValueText={(v) => `${v} 像素`}
          />
          <InlineSlider
            label="面板与卡片不透明度"
            aria-label="面板与卡片不透明度"
            min={45}
            max={98}
            step={1}
            disabled={!wallpaper.hasImage}
            value={Math.round(wallpaper.surfaceOpacity * 100)}
            onValueChange={(v) => updateWallpaper({ surfaceOpacity: v / 100 })}
            format={(v) => `${v}%`}
            formatValueText={(v) => `${v}%`}
          />

          <div className="grid grid-cols-2 gap-2 pt-1">
            <div className="flex items-center justify-between rounded-md border border-border bg-background/60 px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">显示范围</span>
              <div className="flex gap-1">
                {(
                  [
                    { id: "window", label: "全窗口" },
                    { id: "chat", label: "仅对话" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!wallpaper.hasImage}
                    onClick={() => updateWallpaper({ scope: item.id })}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] transition-colors cursor-pointer disabled:cursor-not-allowed",
                      wallpaper.scope === item.id
                        ? "bg-primary text-primary-foreground font-medium"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between rounded-md border border-border bg-background/60 px-2.5 py-1.5 text-xs">
              <span className="text-muted-foreground">铺满方式</span>
              <div className="flex gap-1">
                {(
                  [
                    { id: "cover", label: "铺满" },
                    { id: "contain", label: "完整" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!wallpaper.hasImage}
                    onClick={() => updateWallpaper({ fit: item.id })}
                    className={cn(
                      "rounded px-2 py-0.5 text-[11px] transition-colors cursor-pointer disabled:cursor-not-allowed",
                      wallpaper.fit === item.id
                        ? "bg-primary text-primary-foreground font-medium"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
};
