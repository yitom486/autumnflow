// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
  GEN_UI_MAX_SVG_BYTES,
  applyGenUiPatch,
  buildAutumnFlowGenUiPrompt,
  createAutumnFlowGenUiLibrary,
  normalizeGenUiSpec,
  repairAndValidateGenUiSpec,
  type PresentGenUiSpecEnvelope,
} from "../../shared/gen-ui";
import {
  evaluateGenUiComputed,
  evaluateGenUiComputedDetailed,
  evaluateGenUiCondition,
  hasExtendedGenUiExprSyntax,
  resolveGenUiValue,
} from "../../shared/gen-ui-expr";
import { parseGenUiStream } from "../../shared/gen-ui-stream";
import { compileReactArtifactSource } from "../../server/universal/react-artifact-compiler";

describe("GenUI contract & forgiving parser", () => {
  it("accepts 500 items and rejects partial inputs for tools, streams and patches", () => {
    const flags = Array(500).fill(0);
    const full = normalizeGenUiSpec({ type: "Text", state: { flags } });
    if (!full.ok) throw new Error(full.error);
    expect(full.value.state?.flags).toHaveLength(500);
    const state = { flags: [...flags, 1] };
    const issue = { code: "ARRAY_TRUNCATED", originalCount: 501, limit: 500 };
    expect(normalizeGenUiSpec({ type: "Table", props: { rows: state.flags } }))
      .toMatchObject({ ok: false, diagnostics: [issue] });
    const stream = JSON.stringify({ state }) + '\n{"type":"Text"}';
    expect(parseGenUiStream(stream)).toMatchObject({ failed: true, spec: null, diagnostics: [issue] });
    const base: PresentGenUiSpecEnvelope = { title: "统计", id: "stats", spec: full.value };
    expect(applyGenUiPatch(base, { state })).toMatchObject({ ok: false, diagnostics: [issue] });
  });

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

  it("preserves SvgVisual (>8000 chars) and CodeBlock without silent mid-tag truncation, and warns over SVG byte cap", () => {
    const cells = Array.from({ length: 120 }, (_, i) => {
      const x = (i % 12) * 40;
      const y = Math.floor(i / 12) * 40;
      return `<rect x="${x}" y="${y}" width="36" height="36" fill="#df8619" opacity="{{clamp(k/16,0,1)}}" rx="4"/><text x="${x + 18}" y="${y + 22}">${i}</text>`;
    }).join("");
    const largeSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 400">${cells}</svg>`;
    expect(largeSvg.length).toBeGreaterThan(11_000);

    const longCode = "const line = 'autumnflow';\n".repeat(450); // ~12,150 chars
    expect(longCode.length).toBeGreaterThan(10_000);

    const res = normalizeGenUiSpec({
      root: "main",
      state: { k: 4 },
      elements: {
        main: { type: "Stack", children: ["plot", "snippet"] },
        plot: { type: "SvgVisual", props: { title: "4x4 DCT", svg: largeSvg } },
        snippet: { type: "CodeBlock", props: { language: "ts", code: longCode } },
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.elements.plot?.props?.svg).toBe(largeSvg);
    expect(res.value.elements.snippet?.props?.code).toBe(longCode);
    expect(res.warnings).toBeUndefined();

    // Over GEN_UI_MAX_SVG_BYTES emits explicit warning instead of silently cutting XML
    const oversizedSvg = `<svg viewBox="0 0 100 100"><text>${"x".repeat(GEN_UI_MAX_SVG_BYTES + 256)}</text></svg>`;
    const oversized = normalizeGenUiSpec({
      root: "plot",
      elements: {
        plot: { type: "SvgVisual", props: { svg: oversizedSvg } },
      },
    });
    expect(oversized.ok).toBe(true);
    if (!oversized.ok) return;
    expect(oversized.value.elements.plot?.props?.svg).toBe(oversizedSvg);
    expect(oversized.warnings?.some((w) => w.message.includes("SvgVisual 体积超过"))).toBe(true);
  });

  it("accepts top-level component arrays, envelope array specs, and nested Tabs with Compare/Table children", () => {
    const arrRes = normalizeGenUiSpec([
      { type: "Metric", label: "吞吐", value: "120k/s" },
      {
        type: "Chart",
        chartType: "bar",
        categories: ["A", "B"],
        series: [{ name: "耗时", data: [12, 28] }],
      },
    ]);
    expect(arrRes.ok).toBe(true);
    if (!arrRes.ok) return;
    const rootEl = arrRes.value.elements[arrRes.value.root];
    expect(rootEl?.type).toBe("Stack");
    expect(rootEl?.children).toHaveLength(2);
    expect(arrRes.value.elements[rootEl!.children![0]!]?.type).toBe("Metric");
    expect(arrRes.value.elements[rootEl!.children![1]!]?.type).toBe("Chart");

    const envArrRes = normalizeGenUiSpec({
      title: "方案总览",
      state: { mode: "fast" },
      spec: [
        { type: "Callout", content: "概要说明" },
        { type: "Metric", label: "模式", value: "{{mode}}" },
      ],
    });
    expect(envArrRes.ok).toBe(true);
    if (!envArrRes.ok) return;
    expect(envArrRes.value.state).toEqual({ mode: "fast" });
    expect(envArrRes.value.elements[envArrRes.value.root]?.children).toHaveLength(2);

    const tabsRes = normalizeGenUiSpec({
      type: "Tabs",
      items: [
        { id: "cmp", label: "对比" },
        { id: "tbl", label: "明细" },
      ],
      children: [
        {
          type: "Compare",
          items: [
            { title: "方案 A", pros: ["轻量"] },
            { title: "方案 B", pros: ["高扩展"] },
          ],
        },
        {
          type: "Table",
          columns: ["维度", "A", "B"],
          rows: [["复杂度", "低", "中"]],
        },
      ],
    });
    expect(tabsRes.ok).toBe(true);
    if (!tabsRes.ok) return;
    const tabsRoot = tabsRes.value.elements[tabsRes.value.root];
    expect(tabsRoot?.type).toBe("Tabs");
    expect(tabsRoot?.children).toHaveLength(2);
    expect(tabsRes.value.elements[tabsRoot!.children![0]!]?.type).toBe("Compare");
    expect(tabsRes.value.elements[tabsRoot!.children![1]!]?.type).toBe("Table");

    const emptyArr = normalizeGenUiSpec([]);
    expect(emptyArr.ok).toBe(false);
    if (!emptyArr.ok) {
      expect(emptyArr.error).toContain("数组为空");
    }

    const emptyEnvArr = normalizeGenUiSpec({ title: "空视图", spec: [] });
    expect(emptyEnvArr.ok).toBe(false);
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

  it("parses top-level JSON arrays and auto-wraps multiple rootless JSONL elements into a Stack", () => {
    const arrayRaw = JSON.stringify([
      { type: "Metric", label: "内存", value: "2.4 MiB" },
      { type: "Progress", label: "CPU", value: 18, max: 100 },
    ]);
    const fromArray = parseGenUiStream(arrayRaw, { closed: true });
    expect(fromArray.failed).toBe(false);
    expect(fromArray.spec).not.toBeNull();
    const arrRoot = fromArray.spec!.elements[fromArray.spec!.root];
    expect(arrRoot?.type).toBe("Stack");
    expect(arrRoot?.children).toHaveLength(2);

    const rootlessJsonl = [
      '{"title":"分步排查"}',
      '{"id":"s1","type":"Stepper","steps":[{"title":"定位","status":"done"},{"title":"验证","status":"active"}]}',
      '{"id":"a1","type":"Accordion","items":[{"title":"常见原因","content":"检查端口占用"}]}',
    ].join("\n");
    const fromRootless = parseGenUiStream(rootlessJsonl, { closed: true });
    expect(fromRootless.failed).toBe(false);
    expect(fromRootless.title).toBe("分步排查");
    const wrappedRoot = fromRootless.spec!.elements[fromRootless.spec!.root];
    expect(wrappedRoot?.type).toBe("Stack");
    expect(wrappedRoot?.children).toEqual(["s1", "a1"]);

    // Bottom-up JSONL without explicit root selects the sole unreferenced container as root
    const bottomUpJsonl = [
      '{"id":"m1","type":"Metric","label":"A","value":"1"}',
      '{"id":"m2","type":"Metric","label":"B","value":"2"}',
      '{"id":"grid","type":"Grid","columns":2,"children":["m1","m2"]}',
    ].join("\n");
    const fromBottomUp = parseGenUiStream(bottomUpJsonl, { closed: true });
    expect(fromBottomUp.failed).toBe(false);
    expect(fromBottomUp.spec?.root).toBe("grid");

    // Explicit root is strictly preserved even if extra orphan elements exist
    const explicitRootJsonl = [
      '{"title":"显式根","root":"m1"}',
      '{"id":"m1","type":"Metric","label":"主指标","value":"42"}',
      '{"id":"extra","type":"Text","content":"未挂载"}',
    ].join("\n");
    const fromExplicit = parseGenUiStream(explicitRootJsonl, { closed: true });
    expect(fromExplicit.failed).toBe(false);
    expect(fromExplicit.spec?.root).toBe("m1");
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

  it("handles deep ternary lookup chains (40 branches) and XML-escaped interpolation for SvgVisual", () => {
    const chain =
      Array.from({ length: 40 }, (_, i) => `k == ${i} ? ${i * 10}`).join(" : ") + " : -1";
    const scope = evaluateGenUiComputed({ k: 39, label: 'A & B < "10"' }, { val: chain });
    expect(scope.val).toBe(390);
    expect(
      resolveGenUiValue('<svg><text>{{label}}</text></svg>', scope, { escapeXml: true }),
    ).toBe("<svg><text>A &amp; B &lt; &quot;10&quot;</text></svg>");

    // Concise array/index lookup helpers (at / pick)
    const lookup = evaluateGenUiComputed(
      { k: 2, errs: [6.25, 5.86, 4.09, 0] },
      {
        viaAt: "at(errs, k)",
        viaNegAt: "at(errs, -1)",
        viaPick: "pick(k, 'dc', 'low', 'mid', 'full')",
        viaClampPick: "pick(99, 'a', 'b')",
      },
    );
    expect(lookup.viaAt).toBe(4.09);
    expect(lookup.viaNegAt).toBe(0);
    expect(lookup.viaPick).toBe("mid");
    expect(lookup.viaClampPick).toBe("b");

    // Heatmap alias canonicalization
    const hm = normalizeGenUiSpec({
      root: "h",
      elements: {
        h: { type: "matrix_grid", props: { values: [[1, -2], [3, 0]] } },
      },
    });
    expect(hm.ok).toBe(true);
    if (hm.ok) {
      expect(hm.value.elements.h?.type).toBe("Heatmap");
    }
  });

  it("auto-repairs specs via @yitom/genui-core 0.1.9 while validating custom Heatmap cleanly", () => {
    const raw = normalizeGenUiSpec({
      root: "grid",
      elements: {
        grid: { type: "Grid", props: { columns: "auto" }, children: ["ch", "hm"] },
        ch: {
          type: "Chart",
          props: {
            chartType: "column",
            xKey: "Month",
            yKey: "Value",
            data: [
              { month: "Jan", value: 12 },
              { month: "Feb", value: 28 },
            ],
          },
        },
        hm: {
          type: "Heatmap",
          props: { values: [[1, -1], [0, 2]], title: "残差" },
        },
      },
    });
    expect(raw.ok).toBe(true);
    if (!raw.ok) return;

    const { spec, repairs, issues } = repairAndValidateGenUiSpec(raw.value);
    expect(repairs.length).toBeGreaterThanOrEqual(3);
    expect(spec.elements.grid?.props?.columns).toBe(2);
    expect(spec.elements.ch?.props?.chartType).toBe("bar");
    expect(spec.elements.ch?.props?.xKey).toBe("month");
    expect(spec.elements.ch?.props?.yKey).toBe("value");
    expect(issues).toHaveLength(0);

    const detailed = evaluateGenUiComputedDetailed({ bad: "10 / 0", ok: "2 + 3" }, {});
    expect(detailed.scope.ok).toBe(5);
    expect(detailed.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "DIVISION_BY_ZERO", path: "computed.bad" }),
      ]),
    );

    expect(hasExtendedGenUiExprSyntax("2**bits")).toBe(true);
    expect(hasExtendedGenUiExprSyntax("pct(a, b, 1)")).toBe(true);
    expect(hasExtendedGenUiExprSyntax("workers * 50")).toBe(false);
  });

  it("prunes extension components from model prompts and validation via @yitom/genui-core 0.2.0", () => {
    const fullLib = createAutumnFlowGenUiLibrary(["Heatmap"]);
    const builtinOnlyLib = createAutumnFlowGenUiLibrary([]);

    expect(fullLib.toolDescription).toContain("Heatmap");
    expect(fullLib.promptFor({ intent: "dashboard", channel: "tool" })).toContain("Heatmap");
    expect(buildAutumnFlowGenUiPrompt({ intent: "dashboard", channel: "inline" })).toContain(
      "Heatmap",
    );

    expect(builtinOnlyLib.toolDescription).not.toContain("Heatmap");
    expect(builtinOnlyLib.promptFor({ intent: "dashboard", channel: "tool" })).not.toContain(
      "Heatmap",
    );

    const hmSpec = normalizeGenUiSpec({
      root: "h",
      elements: { h: { type: "Heatmap", props: { values: [[1, 2], [3, 4]] } } },
    });
    expect(hmSpec.ok).toBe(true);
    if (!hmSpec.ok) return;
    expect(fullLib.validate(hmSpec.value)).toHaveLength(0);
    expect(builtinOnlyLib.validate(hmSpec.value).length).toBeGreaterThan(0);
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
