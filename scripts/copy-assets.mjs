// Copies non-TS runtime assets into dist/ so the built output is self-contained:
// wasm assets, embedded markdown (docs/spec/skills), the OpenAPI spec, web2 dist.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// docs/, spec/, skills/, web2/dist resolve via ../../ from both src/ and dist/,
// so only module-relative assets need copying.
const copies = [
  ["src/wasmassets/assets", "dist/wasmassets/assets"],
  ["src/api/openapi.yaml", "dist/api/openapi.yaml"],
];

for (const [src, dst] of copies) {
  const s = path.join(root, src);
  const d = path.join(root, dst);
  if (!fs.existsSync(s)) continue;
  fs.cpSync(s, d, { recursive: true });
  console.log(`copied ${src} -> ${dst}`);
}
