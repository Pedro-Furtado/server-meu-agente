import { build } from "esbuild"

await build({
  entryPoints: ["src/index.ts", "src/migrate.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  outdir: "dist",
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  external: ["pg-native"],
})

console.log("[build] done → dist/index.js + dist/migrate.js")
