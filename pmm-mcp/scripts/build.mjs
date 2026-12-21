import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src", "worker.js");
const DIST = path.join(ROOT, "dist", "worker.js");

fs.mkdirSync(path.dirname(DIST), { recursive: true });
const code = fs.readFileSync(SRC, "utf8");
fs.writeFileSync(DIST, code, "utf8");
console.log(`built ${path.relative(ROOT, DIST)} (${code.length} chars)`);
