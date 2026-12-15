import { describe, it, expect } from "vitest";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Markdown } from "../../src/components/universal/Markdown";
import { guessLanguage } from "../../src/lib/universal-api";
import { reportError, subscribeErrors, dismissError, clearErrors } from "../../src/lib/error-bus";
import { ErrorBoundary } from "../../src/components/ErrorBoundary";

describe("UI rendering and error handling", () => {
  it("Markdown renders headings, lists, inline styles, code and tables", () => {
    const html = renderToString(
      h(Markdown, { text: "# Title\n\n- item one\n- item two\n\n**bold** and `code`\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n" })
    );
    expect(html).toContain("<h1");
    expect(html).toContain("<ul");
    expect(html).toContain("<strong");
    expect(html).toContain("<table");
    expect(html).toContain("const a = 1;");
  });

  it("error bus collects, notifies and dismisses", () => {
    clearErrors();
    const seen: string[][] = [];
    const unsub = subscribeErrors((list) => seen.push(list.map((e) => e.message)));
    const entry = reportError("test-source", new Error("boom"));
    expect(entry.source).toBe("test-source");
    expect(seen.at(-1)).toContain("boom");
    dismissError(entry.id);
    expect(seen.at(-1)).toEqual([]);
    unsub();
    clearErrors();
  });

  it("ErrorBoundary renders children when healthy", () => {
    const html = renderToString(h(ErrorBoundary, null, h("span", null, "healthy")));
    expect(html).toContain("healthy");
  });

  it("guessLanguage maps known extensions and falls back to text", () => {
    expect(guessLanguage("app.tsx")).toBe("tsx");
    expect(guessLanguage("nope.unknownext")).toBe("text");
  });
});
