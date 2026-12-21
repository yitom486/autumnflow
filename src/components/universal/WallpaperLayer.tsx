import React from "react";
import { useThemeStore } from "@/stores/useThemeStore";

interface WallpaperLayerProps {
  scope: "window" | "chat";
}

/**
 * Renders the user-configured background wallpaper photo with real-time
 * opacity, blur, and object-fit controls. Sits strictly behind interactive
 * layers (`pointer-events-none`) and renders `null` when inactive (0 overhead).
 */
export const WallpaperLayer: React.FC<WallpaperLayerProps> = ({ scope }) => {
  const wallpaper = useThemeStore((s) => s.wallpaper);
  const wallpaperUrl = useThemeStore((s) => s.wallpaperUrl);

  if (!wallpaper.enabled || !wallpaper.hasImage || !wallpaperUrl || wallpaper.scope !== scope) {
    return null;
  }

  const scale = wallpaper.blur > 0 ? 1 + Math.min(0.08, wallpaper.blur * 0.0035) : 1;

  return (
    <div
      aria-hidden="true"
      data-slot="af-wallpaper-layer"
      data-wallpaper-scope={scope}
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden select-none"
    >
      <img
        src={wallpaperUrl}
        alt=""
        draggable={false}
        className={
          wallpaper.fit === "contain"
            ? "h-full w-full object-contain transition-[opacity,filter] duration-150"
            : "h-full w-full object-cover transition-[opacity,filter] duration-150"
        }
        style={{
          opacity: wallpaper.opacity,
          filter: wallpaper.blur > 0 ? `blur(${wallpaper.blur}px)` : undefined,
          transform: scale > 1 ? `scale(${scale.toFixed(4)})` : undefined,
        }}
      />
    </div>
  );
};
