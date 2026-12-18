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
    entry: [
      "src/index.ts",
      "src/schedule-cron.ts",
      "src/schedules.ts",
      "src/settings.ts",
    ],
    format: "esm",
    outDir: "dist",
    platform: "neutral",
    target: "es2022",
  },
  run: {
    tasks: {
      build: "vp pack",
      test: "vp test run",
      typecheck: "node ../../scripts/typecheck.mjs",
    },
  },
})
