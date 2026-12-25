/**
 * Unified Streamdown `CodeHighlighterPlugin` backed by AutumnFlow's single shared
 * `shiki-highlighter.ts` (`shiki/core` + JS regex engine + curated on-demand langs).
 *
 * Replaces `@streamdown/code`, which previously imported full `shiki` (Oniguruma
 * WASM + 200+ grammars) and instantiated a separate Shiki highlighter per language.
 */
import type { GrammarState, HighlighterCore, ThemedToken } from "@shikijs/types";
import type {
  CodeHighlighterPlugin,
  HighlightOptions,
  HighlightResult,
  ThemeInput,
} from "streamdown";
import {
  SHIKI_DARK_THEME,
  SHIKI_LIGHT_THEME,
  SHIKI_SUPPORTED_LANGUAGES,
  ensureLanguage,
  getHighlighter,
  getLoadedHighlighterSync,
  isSupportedShikiLanguage,
  normalizeShikiLanguage,
} from "@/lib/shiki-highlighter";

const MAX_TOKEN_CACHE_ENTRIES = 1_000;
const MAX_TOKEN_CACHE_COST = 150_000;
const CHARS_PER_COST_UNIT = 64;
const MAX_PREFIX_CACHE_PER_KEY = 4;

interface TokenCacheEntry {
  cost: number;
  result: HighlightResult;
}

interface PrefixCacheEntry {
  prefix: string;
  rows: ThemedToken[][];
  grammarState: GrammarState | undefined;
}

const tokenCache = new Map<string, TokenCacheEntry>();
let totalTokenCacheCost = 0;
const prefixCache = new Map<string, PrefixCacheEntry[]>();

function estimateCost(code: string, result: HighlightResult): number {
  let cost = result.tokens.length + Math.ceil(code.length / CHARS_PER_COST_UNIT);
  for (const line of result.tokens) {
    cost += line.length;
  }
  return cost;
}

function getCachedTokens(key: string): HighlightResult | null {
  const entry = tokenCache.get(key);
  if (!entry) return null;
  tokenCache.delete(key);
  tokenCache.set(key, entry);
  return entry.result;
}

function deleteCachedTokens(key: string): void {
  const entry = tokenCache.get(key);
  if (!entry) return;
  tokenCache.delete(key);
  totalTokenCacheCost -= entry.cost;
}

function putCachedTokens(key: string, code: string, result: HighlightResult): void {
  deleteCachedTokens(key);
  const cost = estimateCost(code, result);
  tokenCache.set(key, { cost, result });
  totalTokenCacheCost += cost;
  while (
    (totalTokenCacheCost > MAX_TOKEN_CACHE_COST || tokenCache.size > MAX_TOKEN_CACHE_ENTRIES) &&
    tokenCache.size > 1
  ) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    deleteCachedTokens(oldest);
  }
}

function takePrefixEntry(bucketKey: string, code: string): PrefixCacheEntry | undefined {
  const list = prefixCache.get(bucketKey);
  if (!list) return undefined;
  const idx = list.findIndex((entry) => code.startsWith(entry.prefix));
  if (idx === -1) return undefined;
  return list.splice(idx, 1)[0];
}

function pushPrefixEntry(bucketKey: string, entry: PrefixCacheEntry): void {
  let list = prefixCache.get(bucketKey);
  if (!list) {
    list = [];
    prefixCache.set(bucketKey, list);
  }
  list.unshift(entry);
  if (list.length > MAX_PREFIX_CACHE_PER_KEY) {
    list.pop();
  }
}

function shiftTokenOffsets(lines: ThemedToken[][], delta: number): void {
  if (delta === 0) return;
  for (const line of lines) {
    for (const token of line) {
      token.offset += delta;
    }
  }
}

function tokenizeIncremental(
  hl: HighlighterCore,
  code: string,
  lang: string,
  themes: { light: string; dark: string },
): HighlightResult {
  const bucketKey = `${lang}:${themes.light}:${themes.dark}`;
  const prev = takePrefixEntry(bucketKey, code);
  let prefix = prev ? prev.prefix : "";
  let rows = prev ? prev.rows : [];
  let grammarState = prev?.grammarState;

  const lastNewlineEnd = code.lastIndexOf("\n") + 1;
  if (lastNewlineEnd > prefix.length) {
    const completed = hl.codeToTokens(code.slice(prefix.length, lastNewlineEnd), {
      lang,
      themes,
      grammarState,
    });
    const completedRows = completed.tokens;
    // `slice(..., lastNewlineEnd)` ends with `\n`, producing a trailing empty token row.
    completedRows.pop();
    shiftTokenOffsets(completedRows, prefix.length);
    rows = rows.concat(completedRows);
    grammarState = completed.grammarState;
    prefix = code.slice(0, lastNewlineEnd);
    pushPrefixEntry(bucketKey, { prefix, rows, grammarState });
  } else if (prev) {
    pushPrefixEntry(bucketKey, prev);
  }

  const tail = hl.codeToTokens(code.slice(lastNewlineEnd), {
    lang,
    themes,
    grammarState,
  });
  shiftTokenOffsets(tail.tokens, lastNewlineEnd);
  return {
    bg: tail.bg,
    fg: tail.fg,
    rootStyle: tail.rootStyle,
    tokens: rows.concat(tail.tokens),
  };
}

const RESOLVED_THEMES = {
  light: SHIKI_LIGHT_THEME,
  dark: SHIKI_DARK_THEME,
} as const;

export function clearStreamdownCodeCache(): void {
  tokenCache.clear();
  prefixCache.clear();
  totalTokenCacheCost = 0;
}

export function createStreamdownCodePlugin(): CodeHighlighterPlugin {
  const defaultThemes: [ThemeInput, ThemeInput] = [SHIKI_LIGHT_THEME, SHIKI_DARK_THEME];

  return {
    name: "shiki",
    type: "code-highlighter",
    getThemes() {
      return defaultThemes;
    },
    getSupportedLanguages() {
      return [...SHIKI_SUPPORTED_LANGUAGES];
    },
    supportsLanguage(language: string) {
      return isSupportedShikiLanguage(language);
    },
    highlight(options: HighlightOptions, callback?: (result: HighlightResult) => void) {
      const normalized = normalizeShikiLanguage(options.language);
      const lang = isSupportedShikiLanguage(normalized) ? normalized : "plaintext";
      const themes = RESOLVED_THEMES;
      const cacheKey = `${lang}:${themes.light}:${themes.dark}\n${options.code}`;

      const cached = getCachedTokens(cacheKey);
      if (cached) return cached;

      const syncHl = getLoadedHighlighterSync();
      if (syncHl) {
        const loaded =
          lang === "plaintext" ||
          (typeof syncHl.getLoadedLanguages === "function" &&
            syncHl.getLoadedLanguages().includes(lang));
        if (loaded) {
          const result = tokenizeIncremental(syncHl, options.code, lang, themes);
          if (!options.isIncomplete) putCachedTokens(cacheKey, options.code, result);
          return result;
        }
      }

      void (async () => {
        try {
          const hl = await getHighlighter();
          const resolvedLang = await ensureLanguage(hl, lang);
          const alreadyCached = getCachedTokens(cacheKey);
          if (alreadyCached) {
            callback?.(alreadyCached);
            return;
          }
          const result = tokenizeIncremental(hl, options.code, resolvedLang, themes);
          if (!options.isIncomplete) putCachedTokens(cacheKey, options.code, result);
          callback?.(result);
        } catch (err) {
          console.error("[Streamdown Code] Failed to highlight code:", err);
        }
      })();

      return null;
    },
  };
}

export const streamdownCodePlugin: CodeHighlighterPlugin = createStreamdownCodePlugin();
