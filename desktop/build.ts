// Bundle Electron main + preload for Node (Electron ships its own Node).
// Run: bun desktop/build.ts
// node-pty stays external: native .node can neither be bundled nor loaded
// from inside asar (see package.json#build files/asarUnpack).
import { cp, mkdir } from "node:fs/promises";
const EXTERNAL = ["electron", "node-pty"];
const main = await Bun.build({
  entrypoints: ["desktop/main.ts"],
  target: "node",
  format: "cjs",
  minify: true,
  external: EXTERNAL,
  outdir: "electron-dist",
  naming: "main.cjs",
});
const preload = await Bun.build({
  entrypoints: ["desktop/preload.ts"],
  target: "node",
  format: "cjs",
  minify: true,
  external: ["electron"],
  outdir: "electron-dist",
  naming: "preload.cjs",
});
const host = await Bun.build({
  entrypoints: ["desktop/host.ts"],
  target: "node",
  format: "cjs",
  minify: true,
  external: EXTERNAL,
  outdir: "electron-dist",
  naming: "host.cjs",
});
const daemon = await Bun.build({
  entrypoints: ["desktop/daemon.ts"],
  target: "node",
  format: "cjs",
  minify: true,
  external: EXTERNAL,
  outdir: "electron-dist",
  naming: "daemon.cjs",
});
if (!main.success || !preload.success || !host.success || !daemon.success) {
  console.error("electron bundle failed");
  process.exit(1);
}
await mkdir("electron-dist/skills", { recursive: true });
await cp("server/universal/skills", "electron-dist/skills", { recursive: true });
await cp("node_modules/quickjs-wasi/quickjs.wasm", "electron-dist/quickjs.wasm");
console.log("electron-dist/main.cjs + preload.cjs + host.cjs + daemon.cjs + quickjs.wasm ready");
