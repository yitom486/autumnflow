import { describe, it, expect, beforeEach } from "vitest";
import React from "react";
import { renderToString as renderHtml } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useThemeStore, THEMES, type ThemeId } from "@/stores/useThemeStore";
import {
  BUILTIN_THEME_SKINS,
  DEFAULT_CUSTOM_THEME,
  contrastRatio,
  deriveThemeTokens,
  hslToHex,
} from "@/lib/theme-presets";
import { TitleBar } from "@/components/universal/TitleBar";
import { StudioHeader } from "@/components/universal/StudioHeader";
import { AppearancePanel } from "@/components/workbench/AppearancePanel";

const renderToString = (element: Parameters<typeof renderHtml>[0]) =>
  renderHtml(React.createElement(QueryClientProvider, { client: new QueryClient() }, element));

describe("Theme Store & Window TitleBar & StudioHeader", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = "";
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-skin");
    document.documentElement.removeAttribute("data-wallpaper");
    useThemeStore.getState().setSkin("autumn");
    useThemeStore.getState().setTheme("dark");
  });

  it("provides valid presets for all 4 brightness themes", () => {
    const keys: ThemeId[] = ["dark", "oled", "dim", "light"];
    for (const key of keys) {
      const meta = THEMES[key];
      expect(meta).toBeDefined();
      expect(meta.id).toBe(key);
      expect(meta.name).toBeTruthy();
      expect(meta.overlayColor).toMatch(/^#[0-9a-fA-F]{6}$/);
      expect(meta.overlaySymbolColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
  });

  it("updates DOM data-theme attribute and dark class when switching themes", () => {
    const store = useThemeStore.getState();

    // Switch to oled
    store.setTheme("oled");
    expect(useThemeStore.getState().theme).toBe("oled");
    expect(document.documentElement.getAttribute("data-theme")).toBe("oled");
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    // Switch to light
    store.setTheme("light");
    expect(useThemeStore.getState().theme).toBe("light");
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.classList.contains("light")).toBe(true);

    // Switch to dim
    store.setTheme("dim");
    expect(useThemeStore.getState().theme).toBe("dim");
    expect(document.documentElement.getAttribute("data-theme")).toBe("dim");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("renders pure window TitleBar without application action buttons", () => {
    const html = renderToString(React.createElement(TitleBar));

    expect(html).toContain("AutumnFlow");
    expect(html).toContain("深色");
    // Ensure application action buttons are NOT in the window title bar
    expect(html).not.toContain("变更");
    expect(html).not.toContain("终端");
    expect(html).not.toContain("新会话");
  });

  it("renders StudioHeader below with full workspace action buttons preserved", () => {
    const html = renderToString(
      React.createElement(StudioHeader, {
        agents: [
          {
            id: "codex",
            name: "Codex",
            title: "Codex (OpenAI)",
            command: "codex",
            status: { connected: true, pid: 12345 },
          },
        ],
        activeAgentId: "codex",
        onSelectAgent: () => {},
        onConnect: () => {},
        connecting: false,
        onOpenAuth: () => {},
        onLogout: () => {},
        authOk: true,
        sessionId: "sess-1",
        sessionTitle: "测试会话",
        currentWorkspace: "D:/project/js/Electron/antigravity-acp",
        recentWorkspaces: [],
        onSelectWorkspace: () => {},
        terminalOpen: false,
        onToggleTerminal: () => {},
        hasChangesCwd: true,
        supportsFork: true,
        supportsProviders: false,
        busy: false,
        isStreaming: false,
        onNewSession: () => {},
        onForkSession: () => {},
        onOpenProviders: () => {},
        onOpenChanges: () => {},
        onCloseSession: () => {},
        onDeleteSession: () => {},
        onClearMessages: () => {},
      })
    );

    expect(html).toContain("Codex (OpenAI)");
    expect(html).toContain("antigravity-acp");
    expect(html).toContain("测试会话");
    expect(html).toContain("变更");
    expect(html).toContain("终端");
    expect(html).toContain("新会话");
  });

  it("derives distinct Light and Dark tokens with >= 4.5:1 primary contrast for every built-in dual-mode theme skin", () => {
    const parseHsl = (raw: string): [number, number, number] => {
      const m = raw.match(/(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)%\s+(\d+(?:\.\d+)?)%/);
      if (!m) throw new Error(`Invalid HSL token: ${raw}`);
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };

    for (const skin of BUILTIN_THEME_SKINS) {
      const dark = deriveThemeTokens("dark", skin.id, DEFAULT_CUSTOM_THEME);
      const light = deriveThemeTokens("light", skin.id, DEFAULT_CUSTOM_THEME);

      if (skin.id === "autumn") {
        expect(Object.keys(dark.cssVars)).toHaveLength(0);
        expect(Object.keys(light.cssVars)).toHaveLength(0);
        continue;
      }

      expect(dark.cssVars["--background"]).toBeTruthy();
      expect(light.cssVars["--background"]).toBeTruthy();
      expect(dark.cssVars["--background"]).not.toBe(light.cssVars["--background"]);
      expect(dark.overlayColor).not.toBe(light.overlayColor);

      for (const resolved of [dark, light]) {
        const primHex = hslToHex(...parseHsl(resolved.cssVars["--primary"]!));
        const primFgHex = hslToHex(...parseHsl(resolved.cssVars["--primary-foreground"]!));
        expect(contrastRatio(primHex, primFgHex)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("switches built-in dual-mode skins, saves/applies custom theme presets, and manages wallpaper opacity", async () => {
    const store = useThemeStore.getState();

    // Switch skin to forest, verify light & dark modes keep skin="forest" while updating tokens
    store.setSkin("forest");
    expect(useThemeStore.getState().skin).toBe("forest");
    expect(document.documentElement.getAttribute("data-skin")).toBe("forest");
    const darkBg = document.documentElement.style.getPropertyValue("--background");
    expect(darkBg).toBeTruthy();

    store.setTheme("light");
    expect(useThemeStore.getState().skin).toBe("forest");
    const lightBg = document.documentElement.style.getPropertyValue("--background");
    expect(lightBg).toBeTruthy();
    expect(lightBg).not.toBe(darkBg);

    // Customize accent & save a named preset
    store.updateCustomTheme({ accentHex: "#db4b7b", tintStrength: 60 });
    expect(useThemeStore.getState().skin).toBe("custom");
    const saved = store.saveCustomPreset("樱桃微醺");
    expect(saved).not.toBeNull();
    expect(useThemeStore.getState().customTheme.savedPresets).toHaveLength(1);

    // Switch away and restore saved custom preset
    store.setSkin("ocean");
    expect(useThemeStore.getState().skin).toBe("ocean");
    store.applyCustomPreset(saved!.id);
    expect(useThemeStore.getState().skin).toBe("custom");
    expect(useThemeStore.getState().customTheme.accentHex).toBe("#db4b7b");

    // Upload a mock wallpaper file, adjust opacity/blur/surfaceOpacity, then clear
    const fakeFile = new File(["fake-png"], "bg.png", { type: "image/png" });
    await store.setWallpaperImage(fakeFile);
    expect(useThemeStore.getState().wallpaper.hasImage).toBe(true);
    expect(useThemeStore.getState().wallpaperUrl).toBeTruthy();
    expect(document.documentElement.getAttribute("data-wallpaper")).toBe("on");

    store.updateWallpaper({ opacity: 0.62, blur: 6, surfaceOpacity: 0.72, scope: "chat" });
    expect(useThemeStore.getState().wallpaper.opacity).toBeCloseTo(0.62, 2);
    expect(useThemeStore.getState().wallpaper.blur).toBe(6);
    expect(document.documentElement.getAttribute("data-wallpaper-scope")).toBe("chat");
    expect(document.documentElement.style.getPropertyValue("--af-surface-alpha")).toBe("0.72");

    await store.clearWallpaper();
    expect(useThemeStore.getState().wallpaper.hasImage).toBe(false);
    expect(useThemeStore.getState().wallpaperUrl).toBeNull();
    expect(document.documentElement.getAttribute("data-wallpaper")).toBe("off");

    // AppearancePanel renders cleanly via SSR with all built-in skins and wallpaper controls
    const panelHtml = renderToString(React.createElement(AppearancePanel));
    expect(panelHtml).toContain("砚墨书斋");
    expect(panelHtml).toContain("苍苔松影");
    expect(panelHtml).toContain("照片透明度");
    expect(panelHtml).toContain("自定义配色");
  });
});
