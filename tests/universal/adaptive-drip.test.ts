import { describe, expect, it } from "vitest";
import {
  AdaptiveDripEngine,
  DRIP_COALESCE_INTERVAL_MS,
  DRIP_DRAIN_MS,
  DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS,
  DRIP_STALL_SNAP_MS,
  DRIP_TABLE_HOLD_MAX_MS,
  initialStreamSeed,
  isBareBlockPrefix,
  nextRevealOffset,
  snapStreamSlice,
  snapToSafeCodepointEnd,
} from "@/lib/adaptive-drip";
import { createIncrementalBlockTransform, normalizeDisplayMath, normalizeLooseEmphasis } from "@/lib/markdown-preprocess";

describe("adaptive-drip Markdown-safe snapping", () => {
  it("strips dangling bare Markdown block prefixes without flashing empty blocks", () => {
    expect(isBareBlockPrefix("###")).toBe(true);
    expect(isBareBlockPrefix("-")).toBe(true);
    expect(isBareBlockPrefix("1.")).toBe(true);
    expect(isBareBlockPrefix("```ts")).toBe(true);
    expect(isBareBlockPrefix("| --- | --- |")).toBe(true);
    expect(isBareBlockPrefix("### Heading")).toBe(false);
    expect(isBareBlockPrefix("- item")).toBe(false);

    const md = "Intro line.\n###";
    expect(md.slice(0, snapStreamSlice(md, md.length, false))).toBe("Intro line.");

    const fence = "Intro.\n```ts";
    expect(fence.slice(0, snapStreamSlice(fence, fence.length, false))).toBe("Intro.");
  });

  it("snaps English words cleanly to word boundaries while letting CJK and long URLs flow", () => {
    const english = "The retry loop waits out the window.";
    // Target right inside "retry" -> snaps back to "The "
    const snapped = snapStreamSlice(english, 7, false);
    expect(english.slice(0, snapped)).toBe("The ");

    // CJK characters advance smoothly without stalling
    const cjk = "流式自适应帧节流非常顺滑";
    expect(cjk.slice(0, snapStreamSlice(cjk, 5, false))).toBe("流式自适应");

    // Long unbroken token (> 16 chars) does not freeze for 16 chars
    const longToken = "See abcdefghijklmnopqrstuvwxyz1234567890";
    expect(snapStreamSlice(longToken, 12, false)).toBe(12);

    // Surrogate pair (emoji) never splits
    const emoji = "ok 🚀 done";
    const rocketIdx = emoji.indexOf("🚀");
    expect(snapToSafeCodepointEnd(emoji, rocketIdx + 1)).toBe(rocketIdx + 2);
    expect(snapStreamSlice(emoji, rocketIdx + 1, false)).toBeLessThanOrEqual(rocketIdx);
  });

  it("holds incomplete trailing GFM table rows until newline or quiet release", () => {
    // 1. Header + separator + unfinished first row: holds back entire incomplete table header until first row lands
    const partialFirst = "Summary:\n\n| Name | Value |\n| --- | --- |\n| alpha | 42";
    const heldFirst = snapStreamSlice(partialFirst, partialFirst.length, false);
    expect(partialFirst.slice(0, heldFirst)).toBe("Summary:");

    // 2. Completed first row + unfinished second row: preserves completed rows, holds back only the partial tail row
    const partialSecond = "Summary:\n\n| Name | Value |\n| --- | --- |\n| row1 | 1 |\n| alpha | 42";
    const heldSecond = snapStreamSlice(partialSecond, partialSecond.length, false);
    expect(partialSecond.slice(0, heldSecond)).toBe("Summary:\n\n| Name | Value |\n| --- | --- |\n| row1 | 1 |");

    // 3. Once quiet release is allowed (after 180ms) or newline arrives, it releases cleanly
    const released = snapStreamSlice(partialSecond, partialSecond.length, true);
    expect(partialSecond.slice(0, released)).toBe(partialSecond);

    const completed = `${partialSecond} |\n`;
    expect(completed.slice(0, snapStreamSlice(completed, completed.length, false))).toBe(
      `${partialSecond} |`,
    );
  });

  it("seeds the first clean word on fresh streams so frame 0 is never empty", () => {
    const s1 = "### Overview\nThe engine starts immediately.";
    const seed1 = initialStreamSeed(s1);
    expect(seed1).toBeGreaterThan(0);
    expect(s1.slice(0, seed1)).toContain("Overview");

    const s2 = "你好世界，流式开始。";
    const seed2 = initialStreamSeed(s2);
    expect(seed2).toBeGreaterThan(0);
    expect(seed2).toBeLessThan(s2.length);
  });

  it("computes nextRevealOffset strictly past shown for boundary-aligned wakes", () => {
    const text = "Hello supercalifragilistic world";
    const shown = snapStreamSlice(text, 8, false); // "Hello "
    const next = nextRevealOffset(text, 8, shown, false);
    expect(next).toBeGreaterThan(8);
    expect(snapStreamSlice(text, next, false)).toBeGreaterThan(shown);
  });
});

describe("AdaptiveDripEngine state machine", () => {
  it("smooths 80ms batched server arrivals into monotonic causal flow and disarms when caught up", () => {
    const engine = new AdaptiveDripEngine("", 1000, true);
    const batches = [
      "The adaptive leaky-bucket controller ",
      "tracks incoming batch cadence ",
      "and smooths bursty deltas cleanly.",
    ];

    let text = "";
    let now = 1000;
    let prevShown = 0;

    for (const batch of batches) {
      text += batch;
      const arrival = engine.step({ text, live: true, nowMs: now });
      expect(arrival.shown).toBeGreaterThanOrEqual(prevShown);
      expect(arrival.shown).toBeLessThanOrEqual(text.length);
      prevShown = arrival.shown;

      // Advance 5 frames (80ms) between batches at 60Hz
      for (let f = 0; f < 5; f++) {
        now += 16;
        const r = engine.step({ text, live: true, nowMs: now });
        expect(r.shown).toBeGreaterThanOrEqual(prevShown);
        expect(r.shown).toBeLessThanOrEqual(text.length);
        prevShown = r.shown;
      }
    }

    // Continue stepping until fully caught up -> must reach text.length and disarm (nextWakeMs === null)
    let guard = 0;
    let lastWake: number | null = 1;
    while (lastWake !== null && guard < 120) {
      now += Math.min(16, Math.max(1, lastWake));
      const r = engine.step({ text, live: true, nowMs: now });
      expect(r.shown).toBeGreaterThanOrEqual(prevShown);
      prevShown = r.shown;
      lastWake = r.nextWakeMs;
      guard++;
    }
    expect(prevShown).toBe(text.length);
    expect(lastWake).toBeNull();
  });

  it("preserves a genuine multi-frame smoothing buffer on CJK prose instead of popping chunks in 1–2 frames", () => {
    const engine = new AdaptiveDripEngine("前文：", 1000, true);
    const chunk = "这是一段二十个字左右的中文流式回复内容。";
    const text = `前文：${chunk}`;
    let now = 1000;

    // Arrival via ingest does not instantly snap the whole Chinese chunk
    const ing = engine.ingest({ text, live: true, nowMs: now });
    expect(ing.shown).toBe(3);

    // After 2 frames (32ms), we must still be smoothly gliding (well short of full length)
    now += 16;
    const f1 = engine.step({ text, live: true, nowMs: now });
    now += 16;
    const f2 = engine.step({ text, live: true, nowMs: now });
    expect(f1.shown).toBeGreaterThan(3);
    expect(f2.shown).toBeGreaterThan(f1.shown);
    expect(f2.shown).toBeLessThan(text.length - 5);

    // Eventually catches up cleanly and disarms
    let guard = 0;
    let shown = f2.shown;
    let wake = f2.nextWakeMs;
    while (wake !== null && guard < 60) {
      now += 16;
      const r = engine.step({ text, live: true, nowMs: now });
      expect(r.shown).toBeGreaterThanOrEqual(shown);
      shown = r.shown;
      wake = r.nextWakeMs;
      guard++;
    }
    expect(shown).toBe(text.length);
    expect(wake).toBeNull();
    // Should take at least ~6 frames (~96ms) for a 20-char CJK chunk to feel genuinely cushioned
    expect(guard).toBeGreaterThanOrEqual(4);
  });

  it("holds incomplete trailing table row in holding-table phase and releases after 180ms quiet timeout", () => {
    const initial = "Intro.\n";
    const engine = new AdaptiveDripEngine(initial, 1000, true);
    const withPartialRow = `${initial}| col1 | col2`;

    // Step in realistic 16ms frames until cursor reaches end of partial row (< TABLE_HOLD_MAX_MS)
    let now = 1000;
    engine.ingest({ text: withPartialRow, live: true, nowMs: now });
    let mid = engine.step({ text: withPartialRow, live: true, nowMs: now });
    for (let i = 0; i < 10 && mid.phase !== "holding-table"; i++) {
      now += 16;
      mid = engine.step({ text: withPartialRow, live: true, nowMs: now });
    }
    expect(mid.phase).toBe("holding-table");
    // Strict monotonicity: preserves already-shown `"Intro.\n"` without ever regressing
    expect(withPartialRow.slice(0, mid.shown)).toBe("Intro.\n");
    expect(mid.nextWakeMs).toBeGreaterThan(0);

    // Advance past DRIP_TABLE_HOLD_MAX_MS -> releases cleanly and disarms
    now = 1000 + DRIP_TABLE_HOLD_MAX_MS + 5;
    const released = engine.step({ text: withPartialRow, live: true, nowMs: now });
    expect(released.shown).toBe(withPartialRow.length);
    expect(released.nextWakeMs).toBeNull();
  });

  it("recovers smoothly via 90ms linear drain after a main-thread stall (> 250ms)", () => {
    const engine = new AdaptiveDripEngine("Start ", 1000, true);
    const text = "Start " + "word ".repeat(30);
    engine.step({ text, live: true, nowMs: 1000 });
    // First tick puts cursor behind text.length
    engine.step({ text, live: true, nowMs: 1016 });

    // Simulate 400ms main-thread hitch (> DRIP_STALL_SNAP_MS)
    const hitch = engine.step({ text, live: true, nowMs: 1016 + DRIP_STALL_SNAP_MS + 150 });
    expect(hitch.phase).toBe("draining");
    expect(hitch.nextWakeMs).not.toBeNull();

    // After DRIP_DRAIN_MS completes, fully caught up
    const done = engine.step({
      text,
      live: true,
      nowMs: 1016 + DRIP_STALL_SNAP_MS + 150 + DRIP_DRAIN_MS + 5,
    });
    expect(done.shown).toBe(text.length);
    expect(done.nextWakeMs).toBeNull();
  });

  it("snaps immediately on snapshot jumps, contractions, and !live, and coalesces in hidden mode", () => {
    const engine = new AdaptiveDripEngine("Base", 1000, true);
    const huge = "Base" + "X".repeat(DRIP_SNAPSHOT_SNAP_THRESHOLD_CHARS + 50);
    const snap = engine.step({ text: huge, live: true, nowMs: 1010 });
    expect(snap.shown).toBe(huge.length);
    expect(snap.nextWakeMs).toBeNull();

    // Contraction resets cleanly
    const shrunk = engine.step({ text: "Short", live: true, nowMs: 1020 });
    expect(shrunk.shown).toBe(5);
    expect(shrunk.nextWakeMs).toBeNull();

    // Coalesce mode defers updates within 33.3ms window and commits after
    const hiddenEngine = new AdaptiveDripEngine("A", 2000, true);
    const c1 = hiddenEngine.step({ text: "ABCDE", live: true, nowMs: 2010, coalesce: true });
    expect(c1.shown).toBe(1);
    expect(c1.nextWakeMs).toBeGreaterThan(0);

    const c2 = hiddenEngine.step({
      text: "ABCDE",
      live: true,
      nowMs: 2000 + DRIP_COALESCE_INTERVAL_MS + 5,
      coalesce: true,
    });
    expect(c2.shown).toBe(5);
    expect(c2.nextWakeMs).toBeNull();
  });

  it("drains remaining tail buffer linearly over 90ms when live flips false, and snaps immediately if already caught up", () => {
    const engine = new AdaptiveDripEngine("前文：", 1000, true);
    const text = "前文：这是一段在回合结束时还没吐完的收尾文字。";
    engine.ingest({ text, live: true, nowMs: 1000 });
    // Advance one frame so buffer still has remaining tail
    const liveStep = engine.step({ text, live: true, nowMs: 1016 });
    expect(liveStep.shown).toBeLessThan(text.length);

    // Turn ends (`live: false`) -> enters 90ms draining phase instead of popping instantly
    const endIngest = engine.ingest({ text, live: false, nowMs: 1020 });
    expect(endIngest.phase).toBe("draining");
    expect(endIngest.nextWakeMs).not.toBeNull();

    // Halfway through 90ms drain (~45ms) -> smoothly progressing, not snapped yet
    const mid = engine.step({ text, live: false, nowMs: 1020 + DRIP_DRAIN_MS / 2 });
    expect(mid.phase).toBe("draining");
    expect(mid.shown).toBeGreaterThan(liveStep.shown);
    expect(mid.shown).toBeLessThan(text.length);

    // At 90ms -> cleanly finishes in `done` phase and disarms
    const done = engine.step({ text, live: false, nowMs: 1020 + DRIP_DRAIN_MS + 1 });
    expect(done.shown).toBe(text.length);
    expect(done.phase).toBe("done");
    expect(done.nextWakeMs).toBeNull();

    // Already caught-up engine finishes immediately with zero extra frames
    const caughtUp = new AdaptiveDripEngine("已完整显示", 2000, true);
    const instantEnd = caughtUp.ingest({ text: "已完整显示", live: false, nowMs: 2010 });
    expect(instantEnd.shown).toBe(5);
    expect(instantEnd.phase).toBe("done");
    expect(instantEnd.nextWakeMs).toBeNull();
  });
});

describe("createIncrementalBlockTransform for Streamdown normalization", () => {
  it("matches full normalization across streaming deltas including multiline \\[...\\] math", () => {
    const normalize = (md: string): string => {
      let out = md;
      if (out.includes("\\[") || out.includes("\\(")) {
        out = out.replace(
          /(```[\s\S]*?```|`[^`\n]*`)|(\\\[([\s\S]*?)\\\])|(\\\(([^\n]+?)\\\))/g,
          (full, code, _b, blockInner, _i, inlineInner) => {
            if (code) return code;
            if (typeof blockInner === "string") return `\n\n$$\n${blockInner.trim()}\n$$\n\n`;
            if (typeof inlineInner === "string") return `$${inlineInner}$`;
            return full;
          },
        );
      }
      if (out.includes("$$")) out = normalizeDisplayMath(out);
      if (out.includes("*") || out.includes("_")) out = normalizeLooseEmphasis(out);
      return out;
    };

    const inc = createIncrementalBlockTransform(normalize);
    const doc = [
      "第一段 **粗体 **文本与 \\(x+1\\)。",
      "",
      "\\[",
      "a^2 + b^2",
      "",
      "= c^2",
      "\\]",
      "",
      "```ts",
      "const s = '**not bold**';",
      "```",
      "",
      "结尾段落。",
    ].join("\n");

    for (let i = 0; i <= doc.length; i += 5) {
      const prefix = doc.slice(0, i);
      expect(inc(prefix)).toBe(normalize(prefix));
    }
    expect(inc(doc)).toBe(normalize(doc));
  });
});
