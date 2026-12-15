import { describe, expect, it } from "vitest";
import { fileLike, isDangerousLocalPath, resolveFileReference, workspaceLocation } from "@/lib/file-references";

describe("file reference resolution", () => {
  const cwd = "/home/user/projects/go/cardpool-orchestra";

  it("resolves workspace relative paths, line numbers, and heading anchors", () => {
    expect(resolveFileReference("./README.md#L2", { cwd })).toEqual({
      kind: "workspace",
      cwd,
      path: "README.md",
      line: 2,
    });
    expect(
      resolveFileReference("docs/verification/B16-原厂卡板版本查询兼容性分析.md#一、为什么之前失败", { cwd }),
    ).toEqual({
      kind: "workspace",
      cwd,
      path: "docs/verification/B16-原厂卡板版本查询兼容性分析.md",
      anchor: "一、为什么之前失败",
    });
    expect(workspaceLocation("src/main.ts:12:4", cwd)).toEqual({
      path: "src/main.ts",
      line: 12,
    });
  });

  it("resolves paths relative to the currently opened file", () => {
    expect(
      resolveFileReference("./B16-detail.md", {
        cwd,
        currentFilePath: "docs/verification/index.md",
      }),
    ).toEqual({
      kind: "workspace",
      cwd,
      path: "docs/verification/B16-detail.md",
    });

    expect(
      resolveFileReference("../README.md", {
        cwd,
        currentFilePath: "docs/index.md",
      }),
    ).toEqual({
      kind: "workspace",
      cwd,
      path: "README.md",
    });
  });

  it("resolves sibling repository paths as external in-app files rooted at the sibling dir", () => {
    expect(
      resolveFileReference("../cardpool-docs/tools/mcu/B16-V310-V414.md", { cwd }),
    ).toEqual({
      kind: "external",
      cwd: "/home/user/projects/go/cardpool-docs",
      path: "tools/mcu/B16-V310-V414.md",
      absPath: "/home/user/projects/go/cardpool-docs/tools/mcu/B16-V310-V414.md",
    });
  });

  it("prefers extraRoots as workspace roots when matched", () => {
    expect(
      resolveFileReference("../cardpool-docs/wiki/31-MCU.md", {
        cwd,
        extraRoots: ["/home/user/projects/go/cardpool-docs"],
      }),
    ).toEqual({
      kind: "workspace",
      cwd: "/home/user/projects/go/cardpool-docs",
      path: "wiki/31-MCU.md",
    });
  });

  it("supports file:// URLs and Windows paths", () => {
    expect(
      resolveFileReference("file:///C:/repo/docs/report.html#L10", {
        cwd: "C:\\repo",
      }),
    ).toEqual({
      kind: "workspace",
      cwd: "C:/repo",
      path: "docs/report.html",
      line: 10,
    });
  });

  it("rejects dangerous system paths and non-file schemes", () => {
    expect(isDangerousLocalPath("/")).toBe(true);
    expect(isDangerousLocalPath("/etc/passwd")).toBe(true);
    expect(isDangerousLocalPath("C:/Windows/System32/cmd.exe")).toBe(true);
    expect(resolveFileReference("file:///etc/passwd", { cwd })).toBeNull();
    expect(resolveFileReference("/etc/hosts", { cwd })).toBeNull();
    expect(resolveFileReference("C:\\Windows\\System32\\drivers\\etc\\hosts", { cwd: "C:\\repo" })).toBeNull();

    expect(fileLike("https://example.com/a.md", true)).toBe(false);
    expect(fileLike("javascript:alert(1)", true)).toBe(false);
    expect(fileLike("data:text/html,hi", true)).toBe(false);
    expect(fileLike("#heading", true)).toBe(false);
    expect(fileLike("report.html", false)).toBe(true);
    expect(fileLike("diagram.svg", false)).toBe(true);
    expect(fileLike("manual.pdf", false)).toBe(true);
  });
});
