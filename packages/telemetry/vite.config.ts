import { defineConfig } from "vite-plus"

export default defineConfig({
  pack: {
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
    },
    dts: true,
    entry: ["src/index.ts", "src/process-memory.ts"],
    format: "esm",
    outDir: "dist",
    platform: "node",
    target: "node24",
  },
  run: {
    tasks: {
      build: "vp pack",
      test: "vp test run",
      typecheck: "node ../../scripts/typecheck.mjs",
    },
  },
})
