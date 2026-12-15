/**
 * Isomorphic TSX/JSX precompiler for `render_react_sandbox` powered by `sucrase`.
 *
 * Replaces the heavy `@babel/standalone` (~3 MB) runtime with a fast, pure-JS
 * compiler (~80 KB gzip, loaded only in the lazy ReactArtifactCard chunk on the
 * client, and available on the server via `/api/universal/artifacts/compile-react`).
 * Only transforms source code — never executes untrusted code during compilation.
 */
import { transform } from "sucrase";

export const REACT_ARTIFACT_SOURCE_LIMIT_BYTES = 96 * 1024;

const ALLOWED_REQUIRE_MODULES = new Set([
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
]);

export interface CompileReactArtifactResult {
  compiled: string;
  hasDefaultExport: boolean;
  /** First top-level PascalCase component name if no explicit default export was provided. */
  inferredComponentName: string | null;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function compileReactArtifactSource(source: unknown): CompileReactArtifactResult {
  if (typeof source !== "string" || !source.trim()) {
    throw new Error("React 源码须为非空文本");
  }
  const byteLen = utf8Bytes(source);
  if (byteLen > REACT_ARTIFACT_SOURCE_LIMIT_BYTES) {
    throw new Error(
      `React 源码体积 (${Math.round(byteLen / 1024)} KiB) 超过上限 (${Math.round(REACT_ARTIFACT_SOURCE_LIMIT_BYTES / 1024)} KiB)`,
    );
  }

  let compiled: string;
  try {
    ({ code: compiled } = transform(source, {
      transforms: ["typescript", "jsx", "imports"],
      jsxRuntime: "classic",
      production: true,
      filePath: "Artifact.tsx",
    }));
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `React 语法编译失败：${rawMsg}。请检查 JSX 标签闭合、TS 泛型或括号，并确保包含 export default function App() { ... }。`,
    );
  }

  for (const match of compiled.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
    const mod = match[1]!;
    if (!ALLOWED_REQUIRE_MODULES.has(mod)) {
      throw new Error(
        `沙箱不支持导入依赖 "${mod}"，仅允许导入 react、react/jsx-runtime、react-dom、react-dom/client`,
      );
    }
  }

  const hasDefaultExport =
    /\bexports\.\s*default\b/.test(compiled) || /\bmodule\.exports\s*=/.test(compiled);

  let inferredComponentName: string | null = null;
  if (!hasDefaultExport) {
    const fnMatch =
      /(?:^|\n)\s*(?:export\s+)?function\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(source) ??
      /(?:^|\n)\s*(?:export\s+)?(?:const|let|var)\s+([A-Z][A-Za-z0-9_]*)\s*=/.exec(source);
    if (fnMatch?.[1]) {
      inferredComponentName = fnMatch[1];
    }
  }

  return { compiled, hasDefaultExport, inferredComponentName };
}
