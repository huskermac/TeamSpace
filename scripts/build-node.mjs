// Bundles the non-Next.js entry points (worker, migrations, admin scripts) into
// self-contained files under dist/, so the production image needs no extra
// node_modules for them, apart from the two native packages listed in
// `external` below.
import { build } from "esbuild";

const entries = {
  worker: "src/worker/index.ts",
  migrate: "scripts/migrate.ts",
  release: "scripts/release.ts",
  seed: "scripts/seed.ts",
  "grant-admin": "scripts/grant-admin.ts",
};

await build({
  entryPoints: entries,
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  // pg optionally loads a native driver we do not use. sharp (image processing)
  // ships a native binary and heic-convert a WebAssembly decoder; neither can be
  // bundled, so the Dockerfile installs them next to dist/ (dist/node_modules).
  external: ["pg-native", "sharp", "heic-convert"],
  // Some bundled CommonJS dependencies call require(); give ESM output one.
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  logLevel: "info",
});
