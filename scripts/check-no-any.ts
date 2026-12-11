/**
 * Explicit `any` guard.
 *
 * Uses the TypeScript AST (not grep) so English comments containing the word
 * "any" do not trip the check. Covers app code plus test fixtures/E2E so the
 * whole repository stays at zero explicit `any`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dir, "..");
const ROOTS = ["src", "server", "shared", "desktop", "tests", "e2e"];

function collectFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, out);
    else if (entry.isFile() && /\.tsx?$/.test(entry.name)) out.push(full);
  }
}

const files: string[] = [];
for (const root of ROOTS) collectFiles(path.join(ROOT, root), files);

const hits: string[] = [];
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${path.relative(ROOT, file)}:${position.line + 1}:${position.character + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

if (hits.length > 0) {
  console.error(`[check:any] explicit any found (${hits.length}):`);
  for (const hit of hits) console.error(`  - ${hit}`);
  process.exit(1);
}

console.log(`[check:any] OK (${files.length} TypeScript files, 0 explicit any).`);
