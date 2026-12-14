import { it, expect } from "vitest";
import { originalText } from "@/lib/turn-edits";
it("undo preserves existing user edits and refuses overlapping edits", () => {
  const edit = { before: "my work\n", after: "my work\nagent\n" };
  expect(originalText(edit.after, [edit])).toEqual(edit.before);
  expect(() => originalText("other", [edit])).toThrow();
  const patch = "@@ -2,1 +2,1 @@\n-old\n+agent\n";
  expect(originalText("manual\nagent\n", [{ patch }])).toBe("manual\nold\n");
  expect(() => originalText("manual\nother\nagent\n", [{ patch }])).toThrow();
});
