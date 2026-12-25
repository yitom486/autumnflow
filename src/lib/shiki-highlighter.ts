/**
 * Lazy singleton Shiki highlighter shared across Markdown code blocks,
 * NotebookViewer, and beUI AgentCode.
 *
 * Perf: `shiki` is NEVER statically imported. Only `shiki/core`, the JS regex
 * engine (no Oniguruma WASM), the two GitHub themes, and the curated language
 * set in `LANG_LOADERS` are loaded dynamically on demand.
 */
import type {
  HighlighterCore,
  LanguageRegistration,
  ThemeRegistrationAny,
} from "@shikijs/types";

type JsonRecord = Record<string, unknown>;
function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

export const SHIKI_LIGHT_THEME = "github-light-high-contrast";
export const SHIKI_DARK_THEME = "github-dark-default";

/**
 * Short aliases / legacy ids -> canonical shiki language ids.
 * `guessLanguage()` already emits canonical ids; this covers direct callers.
 */
export function normalizeShikiLanguage(raw: string): string {
  const l = (raw || "").trim().toLowerCase();
  const map: Record<string, string> = {
    ts: "typescript",
    cts: "typescript",
    mts: "typescript",
    js: "javascript",
    cjs: "javascript",
    mjs: "javascript",
    jsx: "jsx",
    tsx: "tsx",
    jsonc: "json",
    json5: "json",
    md: "markdown",
    sh: "bash",
    shell: "bash",
    shellscript: "bash",
    zsh: "bash",
    yml: "yaml",
    py: "python",
    py3: "python",
    rs: "rust",
    golang: "go",
    patch: "diff",
    ps1: "powershell",
    pwsh: "powershell",
    "c++": "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    h: "c",
    cs: "csharp",
    scss: "css",
    less: "css",
    htm: "html",
    svg: "xml",
    text: "plaintext",
    txt: "plaintext",
    plain: "plaintext",
  };
  return map[l] || l || "plaintext";
}

/**
 * On-demand language loaders. ONLY these ids ever enter the bundle —
 * each is a separate lazy chunk loaded via `highlighter.loadLanguage()`.
 */
const LANG_LOADERS: Record<string, () => Promise<unknown>> = {
  // Priority set
  typescript: () => import("@shikijs/langs/typescript"),
  tsx: () => import("@shikijs/langs/tsx"),
  javascript: () => import("@shikijs/langs/javascript"),
  jsx: () => import("@shikijs/langs/jsx"),
  json: () => import("@shikijs/langs/json"),
  markdown: () => import("@shikijs/langs/markdown"),
  diff: () => import("@shikijs/langs/diff"),
  bash: () => import("@shikijs/langs/bash"),
  // guessLanguage() coverage
  mdx: () => import("@shikijs/langs/mdx"),
  python: () => import("@shikijs/langs/python"),
  rust: () => import("@shikijs/langs/rust"),
  go: () => import("@shikijs/langs/go"),
  css: () => import("@shikijs/langs/css"),
  html: () => import("@shikijs/langs/html"),
  yaml: () => import("@shikijs/langs/yaml"),
  toml: () => import("@shikijs/langs/toml"),
  powershell: () => import("@shikijs/langs/powershell"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  java: () => import("@shikijs/langs/java"),
  csharp: () => import("@shikijs/langs/csharp"),
  sql: () => import("@shikijs/langs/sql"),
  xml: () => import("@shikijs/langs/xml"),
  vue: () => import("@shikijs/langs/vue"),
};

export const SHIKI_SUPPORTED_LANGUAGES: readonly string[] = Object.keys(LANG_LOADERS);

export function isSupportedShikiLanguage(lang: string): boolean {
  const normalized = normalizeShikiLanguage(lang);
  return normalized in LANG_LOADERS;
}

const THEME_LOADERS: Record<string, () => Promise<unknown>> = {
  "github-dark-default": () => import("@shikijs/themes/github-dark-default"),
  "github-light-high-contrast": () => import("@shikijs/themes/github-light-high-contrast"),
};

function unwrapGrammar(mod: unknown): unknown {
  const m = mod as { default?: unknown };
  return m?.default ?? mod;
}

/**
 * github-light-high-contrast 的注释色 #66707b 在浅色主题的改动行底色
 * （bg-destructive/15、bg-success/15 叠在近白底上）上只有约 3.9–4.0:1，
 * 低于 WCAG AA 的 4.5:1。这里换成同一主题自带的更深一档灰 #4b535d
 * （近白底 7.6:1，红/绿改动行上约 6.0/6.2:1），其余 token 不动。
 */
export const LIGHT_COMMENT_COLOR = "#4b535d";

export function patchLightThemeComments(theme: unknown): unknown {
  const rec = asRecord(theme);
  if (!rec || !Array.isArray(rec.tokenColors)) return theme;
  return {
    ...rec,
    tokenColors: rec.tokenColors.map((rawToken) => {
      const token = asRecord(rawToken);
      if (!token) return rawToken;
      const scopes = Array.isArray(token.scope) ? token.scope : [token.scope];
      if (!scopes.includes("comment")) return rawToken;
      const settings = asRecord(token.settings) ?? {};
      return { ...token, settings: { ...settings, foreground: LIGHT_COMMENT_COLOR } };
    }),
  } as ThemeRegistrationAny;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
let loadedHighlighter: HighlighterCore | null = null;

/** Returns the singleton Shiki highlighter synchronously if already initialized. */
export function getLoadedHighlighterSync(): HighlighterCore | null {
  return loadedHighlighter;
}

export async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
      ]);
      const [darkMod, lightMod, tsMod] = await Promise.all([
        THEME_LOADERS[SHIKI_DARK_THEME](),
        THEME_LOADERS[SHIKI_LIGHT_THEME](),
        LANG_LOADERS["typescript"](),
      ]);
      const hl = await createHighlighterCore({
        langs: [unwrapGrammar(tsMod) as LanguageRegistration],
        themes: [
          unwrapGrammar(darkMod) as ThemeRegistrationAny,
          patchLightThemeComments(unwrapGrammar(lightMod)) as ThemeRegistrationAny,
        ],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      });
      loadedHighlighter = hl;
      return hl;
    })().catch((err) => {
      console.error("[shiki-highlighter] init failed, falling back to plaintext:", err);
      highlighterPromise = null;
      loadedHighlighter = null;
      throw err;
    });
  }
  return highlighterPromise;
}

export async function ensureLanguage(hl: HighlighterCore, lang: string): Promise<string> {
  const normalized = normalizeShikiLanguage(lang);
  if (normalized === "plaintext") return "plaintext";
  try {
    const loaded: string[] =
      typeof hl.getLoadedLanguages === "function" ? hl.getLoadedLanguages() : [];
    if (loaded.includes(normalized)) return normalized;
  } catch {
    // ignore introspection failure, try loading below
  }
  const loader = LANG_LOADERS[normalized];
  if (!loader) {
    console.warn(
      `[shiki-highlighter] unsupported language "${lang}" (normalized "${normalized}"), falling back to plaintext. Supported: ${Object.keys(LANG_LOADERS).join(", ")}`,
    );
    return "plaintext";
  }
  try {
    const mod = await loader();
    await hl.loadLanguage(unwrapGrammar(mod) as LanguageRegistration);
    return normalized;
  } catch (err) {
    console.warn(
      `[shiki-highlighter] language "${normalized}" failed to load, falling back to plaintext:`,
      err,
    );
    return "plaintext";
  }
}
