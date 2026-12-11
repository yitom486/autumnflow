import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Manifest } from "vite";

const gzipBudget = 1_000_000;
const buildDir = process.argv[2] ?? "dist";
const manifest: Manifest = JSON.parse(readFileSync(join(buildDir, ".vite", "manifest.json"), "utf8"));
const modules = new Set<string>();
const scripts = new Set<string>();

function collect(entry: string): void {
  if (modules.has(entry)) return;
  modules.add(entry);
  const chunk = manifest[entry];
  if (!chunk) throw new Error(`Missing Vite manifest entry: ${entry}`);
  if (chunk.file.endsWith(".js")) scripts.add(chunk.file);
  for (const dependency of chunk.imports ?? []) collect(dependency);
}

collect("index.html");
let rawBytes = 0;
let gzipBytes = 0;
for (const script of scripts) {
  const bytes = readFileSync(join(buildDir, script));
  rawBytes += bytes.length;
  gzipBytes += gzipSync(bytes).length;
}

console.log(`Initial JavaScript: ${scripts.size} chunks, ${rawBytes} bytes raw, ${gzipBytes} bytes gzip (budget: ${gzipBudget})`);
if (gzipBytes > gzipBudget) process.exitCode = 1;
