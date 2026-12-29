import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(workerDir, "..");
const distDir = path.join(workerDir, "dist");

const EXTERNAL_PACKAGES = ["@napi-rs/canvas", "pdf-lib", "pdfjs-dist", "qrcode", "tesseract.js"];
const FORBIDDEN_EXTERNAL_PACKAGES = new Set([
  "next",
  "react",
  "react-dom",
  "mongodb",
  "sharp",
  "document-print-utility",
]);

function topLevelPackageName(specifier) {
  const clean = specifier.replace(/^node:/, "");
  const parts = clean.split("/");
  return parts[0].startsWith("@") ? `${parts[0]}/${parts[1] || ""}` : parts[0];
}

fs.rmSync(distDir, { recursive: true, force: true });

const result = await esbuild.build({
  entryPoints: [path.join(workerDir, "src", "server.ts")],
  outfile: path.join(distDir, "server.cjs"),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  tsconfig: path.join(workerDir, "tsconfig.json"),
  external: [...EXTERNAL_PACKAGES, "pdfjs-dist/*"],
  supported: { "dynamic-import": true },
  legalComments: "none",
  metafile: true,
  logLevel: "info",
});

const workerPkg = JSON.parse(fs.readFileSync(path.join(workerDir, "package.json"), "utf8"));
const runtimeDeps = new Set(Object.keys(workerPkg.dependencies || {}));
const builtins = new Set(builtinModules);
const externalPackagesFound = new Set();

for (const output of Object.values(result.metafile.outputs)) {
  for (const imp of output.imports || []) {
    if (!imp.external) continue;
    if (imp.path.startsWith("node:")) continue;
    if (builtins.has(imp.path)) continue;
    const pkgName = topLevelPackageName(imp.path);
    if (FORBIDDEN_EXTERNAL_PACKAGES.has(pkgName) || !runtimeDeps.has(pkgName)) {
      throw new Error(
        `Bundled worker has disallowed external runtime import "${imp.path}" (${pkgName}). ` +
          "All external packages must be listed in pdf-worker dependencies."
      );
    }
    externalPackagesFound.add(pkgName);
  }
}

const publicSource = path.join(repoRoot, "public");
for (const subdir of ["fonts", "assets"]) {
  const from = path.join(publicSource, subdir);
  if (!fs.existsSync(from)) {
    throw new Error(`Required card asset directory is missing: ${from}`);
  }
  fs.cpSync(from, path.join(distDir, "public", subdir), { recursive: true });
}

for (const lang of ["eng", "amh"]) {
  const traineddata = path.join(workerDir, `${lang}.traineddata`);
  if (!fs.existsSync(traineddata) || fs.statSync(traineddata).size < 100_000) {
    throw new Error(`Missing cached OCR language data: ${traineddata}`);
  }
  const targetDir = path.join(distDir, "tessdata");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.copyFileSync(traineddata, path.join(targetDir, `${lang}.traineddata`));
}

console.info(
  `Worker bundle ready: dist/server.cjs (runtime external packages: ${[...externalPackagesFound].sort().join(", ")})`
);
