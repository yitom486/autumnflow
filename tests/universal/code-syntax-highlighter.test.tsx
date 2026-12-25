import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { AcpSyntaxHighlighter } from "@/components/assistant/AcpMarkdown";
import {
  SHIKI_DARK_THEME,
  SHIKI_LIGHT_THEME,
  getHighlighter,
  ensureLanguage,
} from "@/lib/shiki-highlighter";
import {
  clearStreamdownCodeCache,
  streamdownCodePlugin,
} from "@/lib/streamdown-code-plugin";

describe("AcpSyntaxHighlighter", () => {
  it("renders a clean fallback pre code block during initial/SSR mount", () => {
    const code = "const meaning = 42;";
    const html = renderToString(React.createElement(AcpSyntaxHighlighter, { language: "typescript", code }));
    expect(html).toContain("<pre");
    expect(html).toContain("const meaning = 42;");
  });

  it("shiki highlights typescript code tokens correctly with active theme", async () => {
    const code = 'import { createPool } from "generic-pool";';
    const hl = await getHighlighter();
    const lang = await ensureLanguage(hl, "typescript");
    expect(lang).toBe("typescript");

    const htmlDark = hl.codeToHtml(code, { lang: "typescript", theme: "github-dark-default" });
    expect(htmlDark).toContain('class="shiki github-dark-default"');
    // keyword 'import' has shiki token styling
    expect(htmlDark).toContain("import");
    expect(htmlDark).toContain("generic-pool");

    const htmlLight = hl.codeToHtml(code, { lang: "typescript", theme: "github-light-high-contrast" });
    expect(htmlLight).toContain('class="shiki github-light-high-contrast"');
  });

  it("streamdownCodePlugin highlights via shared shiki-highlighter, supports aliases, and caches completed blocks", async () => {
    clearStreamdownCodeCache();
    await getHighlighter();

    expect(streamdownCodePlugin.supportsLanguage("ts")).toBe(true);
    expect(streamdownCodePlugin.supportsLanguage("sh")).toBe(true);
    expect(streamdownCodePlugin.supportsLanguage("unknown-made-up-lang")).toBe(false);

    const code = "const a = 1;\nconst b = 2;";
    const first = streamdownCodePlugin.highlight({
      code,
      language: "ts",
      themes: [SHIKI_LIGHT_THEME, SHIKI_DARK_THEME],
      isIncomplete: false,
    });
    expect(first).not.toBeNull();
    expect(first?.tokens).toHaveLength(2);

    // Second call hits the bounded LRU token cache synchronously with identical object reference.
    const cached = streamdownCodePlugin.highlight({
      code,
      language: "typescript",
      themes: [SHIKI_LIGHT_THEME, SHIKI_DARK_THEME],
      isIncomplete: false,
    });
    expect(cached).toBe(first);

    // Streaming incremental update appends a new line cleanly.
    const streamed = streamdownCodePlugin.highlight({
      code: `${code}\nconst c = a + b;`,
      language: "ts",
      themes: [SHIKI_LIGHT_THEME, SHIKI_DARK_THEME],
      isIncomplete: true,
    });
    expect(streamed?.tokens).toHaveLength(3);
  });
});

