import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist", "worker.js");

await build({
  absWorkingDir: ROOT,
  entryPoints: ["src/worker.js"],
  outfile: DIST,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  charset: "utf8",
});
console.log(`built ${path.relative(ROOT, DIST)} (${fs.statSync(DIST).size} bytes)`);
