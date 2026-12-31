/**
 * 聊天 Markdown 预处理（纯函数，可单测）。
 * - closeOpenFences：流式输出时代码块还没收尾 → 临时补上结束围栏，并去掉末尾半截的 ``` 行，
 *   避免出现裸露的反引号或后面的正文被吞进代码块后又跳回来。
 * - hasMath：是否包含数学公式（决定是否按需加载 KaTeX）。
 */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

export function closeOpenFences(text: string): string {
  if (!text) return text;
  const lines = text.split("\n");
  // 末行是正在输入的半截围栏（`、`` 或只有 ``` 加不完整的语言名也没关系）
  const last = lines[lines.length - 1];
  if (/^ {0,3}`{1,2}$/.test(last)) lines.pop();
  let open: string | null = null;
  for (const l of lines) {
    const m = l.match(FENCE);
    if (!m) continue;
    const marker = m[1];
    if (!open) open = marker;
    else if (marker[0] === open[0] && marker.length >= open.length && l.trim() === marker) open = null;
  }
  const body = lines.join("\n");
  return open ? `${body}${body.endsWith("\n") ? "" : "\n"}${open}` : body;
}

/** $$…$$、\[…\]、\(…\) 或成对的 $x$（不匹配价格如 $5 / $10） */
export function hasMath(text: string): boolean {
  if (!text) return false;
  if (!text.includes("$") && !text.includes("\\[") && !text.includes("\\(")) return false;
  if (/\$\$[\s\S]+?\$\$/.test(text) || /\\\[[\s\S]+?\\\]/.test(text) || /\\\([\s\S]+?\\\)/.test(text)) return true;
  return /(^|[^\\$\w])\$(?!\s)[^$\n]*[^\s$\d][^$\n]*?(?<!\s)\$(?![\w$])/.test(text);
}

/**
 * 规范化 LLM 输出中常见的不符合 CommonMark 右侧边界规范的粗体/斜体定界符：
 * 例如 `出于**防止用户硬件指纹追踪 (Anti-Fingerprinting) **的隐`
 * CommonMark 规定右侧定界符前不得有空格，否则退化为普通星号。
 * 本函数在保护围栏代码块和行内代码的前提下，将内部多余的首尾空格移出定界符外，
 * 确保所有模型输出的强调文本 100% 稳定被解析为 <strong> / <em>。
 */
export function normalizeLooseEmphasis(text: string): string {
  if (!text) return text;
  // 1. 规范化不对称的 3星 vs 2星 强调（如 LLM 输出 ***“电量杀手”** 或 **“电量杀手”*** 导致漏解析并裸露单个星号）
  let normalized = text.replace(
    /(```[\s\S]*?```|`[^`\n]*`)|((?:^|[^*])\*{3}([^*\r\n]+?)\*{2}(?:[^*]|$))|((?:^|[^*])\*{2}([^*\r\n]+?)\*{3}(?:[^*]|$))/g,
    (match, code, _asym1, inner1, _asym2, inner2) => {
      if (code) return code;
      if (inner1) {
        const prefix = match.startsWith("*") ? "" : match[0];
        const suffix = match.endsWith("*") ? "" : match[match.length - 1];
        return `${prefix}**${inner1.trim()}**${suffix}`;
      }
      if (inner2) {
        const prefix = match.startsWith("*") ? "" : match[0];
        const suffix = match.endsWith("*") ? "" : match[match.length - 1];
        return `${prefix}**${inner2.trim()}**${suffix}`;
      }
      return match;
    }
  );

  return normalized.replace(
    /(```[\s\S]*?```|`[^`\n]*`)|(\*\*([^\*\r\n]+?)\*\*(\s*))|(__([^_\r\n]+?)__(\s*))/g,
    (match, code, _boldAsterisk, innerAsterisk, trailingSpaceAsterisk, _boldUnderscore, innerUnderscore, trailingSpaceUnderscore) => {
      if (code) return code;
      if (innerAsterisk) {
        const trimmed = innerAsterisk.trim();
        if (!trimmed) return match;
        const hadTrailingSpaceInside = /\s+$/.test(innerAsterisk);
        const endsWithPunct = /[)\].!?,:;'"’”`~\-_\\]$/.test(trimmed);
        const shouldAddSpaceAfter = hadTrailingSpaceInside || (endsWithPunct && !trailingSpaceAsterisk);
        return `**${trimmed}**${shouldAddSpaceAfter && !trailingSpaceAsterisk ? " " : trailingSpaceAsterisk}`;
      }
      if (innerUnderscore) {
        const trimmed = innerUnderscore.trim();
        if (!trimmed) return match;
        const hadTrailingSpaceInside = /\s+$/.test(innerUnderscore);
        const endsWithPunct = /[)\].!?,:;'"’”`~\-_\\]$/.test(trimmed);
        const shouldAddSpaceAfter = hadTrailingSpaceInside || (endsWithPunct && !trailingSpaceUnderscore);
        return `__${trimmed}__${shouldAddSpaceAfter && !trailingSpaceUnderscore ? " " : trailingSpaceUnderscore}`;
      }
      return match;
    }
  );
}

/**
 * 规范化块级数学公式定界符（$$...$$）：
 * remark-math 要求 display math 的 $$ 必须独占一行，
 * 否则当模型输出 `$$\begin{aligned}` 或 `\end{aligned}$$ 后续正文` 时：
 * 1) 开头的 `\begin{aligned}` 会被 remark-math 误认作代码块语言 meta 从而被剥离；
 * 2) 结尾的 `$$` 无法匹配闭合围栏，导致后续整段中文与粗体被直接吞入公式块，引发 KaTeX 语法报错并在页面标红；
 * 本函数在保护代码块的前提下，将成对的 $$ 及其内部公式体规范格式化为带独占空行与换行的标准块，
 * 并将闭合 $$ 之后的正文平滑还给常规 Markdown 流。
 */
export function normalizeDisplayMath(text: string): string {
  if (!text || !text.includes("$$")) return text;
  // 1. 处理完整闭合的 $$...$$ 块（消除行内紧贴与后置正文吞入问题）
  let result = text.replace(
    /(```[\s\S]*?```|`[^`\n]*`)|(\$\$([\s\S]+?)\$\$)/g,
    (match, code, _math, mathBody) => {
      if (code) return code;
      if (mathBody) {
        const trimmed = mathBody.trim();
        if (!trimmed) return "";
        return `\n\n$$\n${trimmed}\n$$\n\n`;
      }
      return match;
    }
  );

  // 2. 处理流式输出过程中尚未闭合的起始 $$（如 `$$\begin{aligned}`），确保内容换行防止被解析为 meta
  result = result.replace(
    /(```[\s\S]*?```|`[^`\n]*`)|(^|\n)([ \t]*)\$\$([^\n$]+)$/g,
    (match, code, pre, indent, content) => {
      if (code) return code;
      return `${pre}${indent}$$\n${indent}${content}`;
    }
  );

  return result;
}

/**
 * 稳定流式输出期间尚未闭合的 Markdown 表格行：
 * GFM 表格在流式打字期间如果最后一行只有 `| col1 | col2` 缺少收尾 `|`，
 * 可能会导致 GFM 临时回退为段落 `<p>` 引发高度剧烈抖动；在行尾安全补上 ` |`，防止抖动。
 */
export function stabilizeStreamingTable(text: string): string {
  if (!text || !text.includes("|")) return text;
  const lines = text.split("\n");
  const lastLine = lines[lines.length - 1];
  if (lastLine && /^\s*\|.*[^|\s]\s*$/.test(lastLine)) {
    const hasTableContext = lines.some((l) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/.test(l));
    if (hasTableContext) {
      lines[lines.length - 1] = `${lastLine} |`;
      return lines.join("\n");
    }
  }
  return text;
}

/**
 * 综合预处理：闭合流式截断的代码块围栏 + 稳定表格流式行 + 规范化数学公式定界符 + 规范化松散 Markdown 强调标记。
 */
export function preprocessMarkdown(text: string): string {
  return normalizeLooseEmphasis(normalizeDisplayMath(stabilizeStreamingTable(closeOpenFences(text))));
}

/**
 * 查找最后一个安全的块级边界（空行 `\n\n` 之后，且该处没有未闭合的代码围栏、
 * 没有未闭合的 `$$` 块公式，也不处于 GFM 表格中间）。
 * 该边界之前的块已经稳定，流式追加后续字符时无需反复重跑全文正则。
 */
function findSafeCommitOffset(text: string): number {
  const len = text.length;
  let openFenceChar: string | null = null;
  let openFenceLen = 0;
  let inDisplayMath = false;
  let inBracketMath = false;
  let lastSafeOffset = 0;
  let lineStart = 0;

  while (lineStart < len) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? len : nl;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");

    // Track fenced code blocks
    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!openFenceChar) {
        openFenceChar = marker[0];
        openFenceLen = marker.length;
      } else if (
        marker[0] === openFenceChar &&
        marker.length >= openFenceLen &&
        line.trim() === marker
      ) {
        openFenceChar = null;
        openFenceLen = 0;
      }
    } else if (!openFenceChar) {
      // Track `$$` display math parity and `\[` / `\]` display math outside fenced code
      const ddMatches = line.match(/\$\$/g);
      if (ddMatches && ddMatches.length % 2 === 1) {
        inDisplayMath = !inDisplayMath;
      }
      const openBrackets = (line.match(/\\\[/g) ?? []).length;
      const closeBrackets = (line.match(/\\\]/g) ?? []).length;
      if (openBrackets > closeBrackets) inBracketMath = true;
      else if (closeBrackets >= openBrackets && closeBrackets > 0) inBracketMath = false;
    }

    // Blank line outside open fence & display math -> safe block boundary after this newline
    if (
      nl !== -1 &&
      !openFenceChar &&
      !inDisplayMath &&
      !inBracketMath &&
      line.trim().length === 0 &&
      lineStart > 0
    ) {
      // Keep the trailing line inside active tail if there's more text after the blank line
      lastSafeOffset = nl + 1;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  return lastSafeOffset;
}

/**
 * 通用增量块缓存变换器：已闭合的前序顶层块仅变换一次并缓存，后续流式追加
 * 仅对末尾活跃块执行 `transform`（均摊 O(tail) 而非每帧全文 O(N) 正则扫描）。
 */
export function createIncrementalBlockTransform(
  transform: (chunk: string) => string,
): (text: string) => string {
  let committedSource = "";
  let committedOutput = "";
  let lastInput = "";
  let lastResult = "";

  return (text: string): string => {
    if (!text) {
      committedSource = "";
      committedOutput = "";
      lastInput = "";
      lastResult = "";
      return text;
    }
    if (text === lastInput) return lastResult;

    if (committedSource && !text.startsWith(committedSource)) {
      committedSource = "";
      committedOutput = "";
    }

    const activeSlice = text.slice(committedSource.length);
    const safeRel = findSafeCommitOffset(activeSlice);
    if (safeRel > 0) {
      const newlyCommitted = activeSlice.slice(0, safeRel);
      committedSource += newlyCommitted;
      committedOutput += transform(newlyCommitted);
    }

    const tail = text.slice(committedSource.length);
    const result = committedOutput + (tail ? transform(tail) : "");
    lastInput = text;
    lastResult = result;
    return result;
  };
}

/**
 * 增量块缓存预处理器（流式期间均摊 O(1)）：
 * 已闭合的前序顶层块仅预处理一次并缓存；后续 token 到达时仅对末尾活跃块运行正则。
 * 若发生非前缀变化（如轮次结束收缩正文），自动重置缓存。
 */
export function createIncrementalMarkdownPreprocessor(
  extraTransform?: (chunk: string) => string,
): (text: string) => string {
  const runChunk = (chunk: string) =>
    extraTransform ? preprocessMarkdown(extraTransform(chunk)) : preprocessMarkdown(chunk);
  return createIncrementalBlockTransform(runChunk);
}
