// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  applyGenUiPatch,
  normalizeGenUiSpec,
  type PresentGenUiSpecEnvelope,
} from "../../shared/gen-ui";
import {
  evaluateGenUiComputed,
  evaluateGenUiCondition,
  resolveGenUiValue,
} from "../../shared/gen-ui-expr";
import { parseGenUiStream } from "../../shared/gen-ui-stream";
import { compileReactArtifactSource } from "../../server/universal/react-artifact-compiler";

describe("GenUI contract & forgiving parser", () => {
  it("normalizes nested trees, canonicalizes aliases, and strips prototype pollution keys", () => {
    const raw = JSON.parse(
      JSON.stringify({
        type: "vstack",
        children: [
          { type: "kpi", label: "P95", value: "12ms" },
          {
            type: "hstack",
            props: { gap: "sm" },
            children: [{ type: "badge", text: "OK" }, "纯文本子节点"],
          },
        ],
        state: { workers: 4 },
      }),
    ) as Record<string, unknown>;
    (raw.state as Record<string, unknown>)["constructor"] = "bad";

    const res = normalizeGenUiSpec(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.elements[res.value.root]?.type).toBe("Stack");
    const types = Object.values(res.value.elements).map((el) => el.type);
    expect(types).toContain("Metric");
    expect(types).toContain("Badge");
    expect(types).toContain("Text");
    expect(res.value.state).toEqual({ workers: 4 });
  });

  it("rejects cyclic element references with clear diagnostics", () => {
    const res = normalizeGenUiSpec({
      root: "a",
      elements: {
        a: { type: "Stack", children: ["b"] },
        b: { type: "Stack", children: ["a"] },
      },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("循环引用");
  });

  it("applies incremental GenUiPatch cleanly", () => {
    const base: PresentGenUiSpecEnvelope = {
      id: "present-gen-ui-1",
      title: "旧标题",
      spec: {
        root: "r",
        state: { count: 1 },
        elements: {
          r: { type: "Stack", children: ["m1"] },
          m1: { type: "Metric", props: { label: "计数", value: "{{count}}" } },
        },
      },
    };
    const patched = applyGenUiPatch(base, {
      title: "新标题",
      state: { count: 5 },
      computed: { doubled: "count * 2" },
      upsertElements: {
        m2: { type: "Metric", props: { label: "双倍", value: "{{doubled}}" } },
        r: { type: "Stack", children: ["m1", "m2"] },
      },
    });
    expect(patched.ok).toBe(true);
    if (!patched.ok) return;
    expect(patched.value.title).toBe("新标题");
    expect(patched.value.spec.state).toEqual({ count: 5 });
    expect(patched.value.spec.computed).toEqual({ doubled: "count * 2" });
    expect(Object.keys(patched.value.spec.elements)).toEqual(["r", "m1", "m2"]);
  });
});

describe("GenUI streaming JSONL & multiline JSON parser", () => {
  it("parses progressive JSONL lines while stream is still open", () => {
    const chunk = [
      '{"title":"实时估算","root":"r","state":{"n":3}}',
      '{"id":"r","type":"Stack","children":["m1","m2"]}',
      '{"id":"m1","type":"Metric","props":{"label":"数量","value":"{{n}}"}}',
      '{"id":"m2","type":"Metric","props":{"label":"截断中',
    ].join("\n");

    const parsed = parseGenUiStream(chunk, { closed: false });
    expect(parsed.failed).toBe(false);
    expect(parsed.title).toBe("实时估算");
    expect(parsed.spec).not.toBeNull();
    expect(parsed.elementCount).toBe(2);
  });

  it("auto-escapes raw multiline newlines inside JSON strings (e.g. SvgVisual)", () => {
    const multiline = `{
      "title": "架构图",
      "spec": {
        "root": "svg1",
        "elements": {
          "svg1": {
            "type": "SvgVisual",
            "props": {
              "svg": "<svg viewBox=\\"0 0 100 40\\">
<rect width=\\"100\\" height=\\"40\\" fill=\\"var(--primary)\\" />
</svg>"
            }
          }
        }
      }
    }`;
    const parsed = parseGenUiStream(multiline, { closed: true });
    expect(parsed.failed).toBe(false);
    expect(parsed.spec?.elements.svg1?.type).toBe("SvgVisual");
  });
});

describe("GenUI safe expression evaluator", () => {
  it("evaluates chained computed expressions, helpers, and blocks prototype access", () => {
    const scope = evaluateGenUiComputed(
      { workers: 4, cache: true, items: [10, 20, 30] },
      {
        qps: "workers * (cache ? 150 : 50)",
        summary: "round(qps / 100, 1)",
        total: "sum(items)",
        ratio: "pct(20, total, 0)",
        unsafe: "items.constructor",
      },
    );
    expect(scope.qps).toBe(600);
    expect(scope.summary).toBe(6);
    expect(scope.total).toBe(60);
    expect(scope.ratio).toBe("33%");
    expect(scope.unsafe).toBeUndefined();

    expect(evaluateGenUiCondition("cache && workers >= 4", scope)).toBe(true);
    expect(evaluateGenUiCondition("workers > 10", scope)).toBe(false);
    expect(resolveGenUiValue("{{qps}}", scope)).toBe(600);
    expect(resolveGenUiValue("吞吐 {{qps}} req/s（占比 {{ratio}}）", scope)).toBe(
      "吞吐 600 req/s（占比 33%）",
    );
  });

  it("evaluates exponentiation (**), negative exponents, Math.* calls, strict equality, nullish coalescing, and safe methods", () => {
    // Exact real-world bit-depth simulator spec emitted by Codex
    const computed = {
      levels: "2**bits",
      colors: "2**(bits*3)",
      maximum: "2**bits-1",
      ratio: "2**((bits-8)*3)",
    };

    const s8 = evaluateGenUiComputed({ bits: 8 }, computed);
    expect(s8.levels).toBe(256);
    expect(s8.maximum).toBe(255);
    expect(s8.colors).toBe(16_777_216);
    expect(s8.ratio).toBe(1);
    expect(resolveGenUiValue("{{levels}}", s8)).toBe(256);
    expect(resolveGenUiValue("0 ～ {{maximum}}", s8)).toBe("0 ～ 255");
    expect(resolveGenUiValue("{{colors}}", s8)).toBe(16_777_216);
    expect(resolveGenUiValue("{{ratio}} 倍", s8)).toBe("1 倍");

    // 10-bit & 6-bit (negative exponent) & 16-bit (48-bit RGB)
    const s10 = evaluateGenUiComputed({ bits: 10 }, computed);
    expect(s10.levels).toBe(1024);
    expect(s10.maximum).toBe(1023);
    expect(s10.colors).toBe(1_073_741_824);
    expect(s10.ratio).toBe(64);

    const s6 = evaluateGenUiComputed({ bits: 6 }, computed);
    expect(s6.ratio).toBe(2 ** -6);

    const s16 = evaluateGenUiComputed({ bits: 16 }, computed);
    expect(s16.colors).toBe(2 ** 48);

    // Right-associative power, scientific notation, Math.*, strict equality, ??, safe methods
    const ext = evaluateGenUiComputed(
      { mode: "hdr", scale: 1.5, missing: null, tags: ["AV1", "10-bit"] },
      {
        tower: "2 ** 3 ** 2",
        sci: "1e6 * scale",
        mathPow: "Math.pow(2, 10)",
        mathLog: "Math.log2(1024)",
        mathPi: "Math.round(Math.PI * 100) / 100",
        strictEq: "mode === 'hdr' ? 'HDR' : 'SDR'",
        strictNeq: "mode !== 'sdr'",
        fallback: "missing ?? 42",
        formatted: "(2**24).toLocaleString()",
        fixedStr: "(1 / 3).toFixed(2)",
        joined: "tags.join(' / ')",
        hasAv1: "tags.includes('AV1')",
        mathEscape: "Math.constructor",
        strEscape: "'abc'.constructor",
      },
    );
    expect(ext.tower).toBe(512);
    expect(ext.sci).toBe(1_500_000);
    expect(ext.mathPow).toBe(1024);
    expect(ext.mathLog).toBe(10);
    expect(ext.mathPi).toBe(3.14);
    expect(ext.strictEq).toBe("HDR");
    expect(ext.strictNeq).toBe(true);
    expect(ext.fallback).toBe(42);
    expect(ext.formatted).toBe("16,777,216");
    expect(ext.fixedStr).toBe("0.33");
    expect(ext.joined).toBe("AV1 / 10-bit");
    expect(ext.hasAv1).toBe(true);
    expect(ext.mathEscape).toBeUndefined();
    expect(ext.strEscape).toBeUndefined();
  });
});

describe("React artifact sucrase precompiler", () => {
  it("compiles valid TSX and blocks non-whitelisted module imports", () => {
    const ok = compileReactArtifactSource(`
      import React, { useState } from "react";
      export default function App() {
        const [n, setN] = useState<number>(0);
        return <button onClick={() => setN(n + 1)}>{n}</button>;
      }
    `);
    expect(ok.hasDefaultExport).toBe(true);
    expect(ok.compiled).toContain("createElement");

    expect(() =>
      compileReactArtifactSource(`
        import fs from "node:fs";
        export default function App() { return <div>{String(fs)}</div>; }
      `),
    ).toThrow(/不支持导入依赖/);

    expect(() => compileReactArtifactSource("export default function App() { return <div> }")).toThrow(
      /React 语法编译失败/,
    );
  });
});
