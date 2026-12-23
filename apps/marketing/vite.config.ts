import { resolve } from "node:path"

import { defineConfig, lazyPlugins } from "vite-plus"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

import { browserContractsByModule } from "../web/scripts/browser-contracts-by-module"
import { docsContent } from "./content-plugin"
import { lightFirstLoad } from "./light-first-load"
import { stubHearthServer } from "./stub-hearth-server"

const contractsSource = resolve(
  import.meta.dirname,
  "../../packages/contracts/src/index.ts"
)

// The marketing site for kiln.site. Its demos render Hearth's own console and
// editor from apps/web/src, so `@/` resolves there and site code uses `~/`.
const config = defineConfig(({ command }) => ({
  run: {
    tasks: {
      build: {
        command: "vp build && node scripts/critical-css.mjs",
        dependsOn: [{ task: "build", from: "dependencies" }],
        cache: { env: ["GITHUB_SHA", "SOURCE_COMMIT"] },
      },
      typecheck: {
        command: "node ../../scripts/typecheck.mjs",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
    },
  },
  define: {
    // The commit the image was built from, for /install and the site's own
    // telemetry; empty in development.
    "import.meta.env.VITE_KILN_SOURCE_SHA": JSON.stringify(
      command === "serve"
        ? ""
        : (process.env.SOURCE_COMMIT || process.env.GITHUB_SHA || "").trim()
    ),
  },
  envDir: "../..",
  resolve: {
    alias:
      command === "serve"
        ? [{ find: /^@workspace\/contracts$/, replacement: contractsSource }]
        : [],
    // Hearth's components resolve React from apps/web; keep one copy.
    dedupe: ["react", "react-dom"],
    tsconfigPaths: true,
  },
  ssr: command === "serve" ? {} : { noExternal: true },
  // The demo loads parts of Hearth lazily, like its usage charts. Scanning
  // for their dependencies at startup keeps the dev server from re-bundling
  // them mid-session and failing the import.
  optimizeDeps: { entries: ["src/**/*.{ts,tsx}"] },
  server: {
    // Lets a phone on the same tailnet open the dev server by MagicDNS name.
    allowedHosts: [".ts.net"],
    forwardConsole: false,
    host: "0.0.0.0",
  },
  plugins: lazyPlugins(() => [
    docsContent(),
    stubHearthServer(),
    browserContractsByModule(),
    lightFirstLoad(),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ]),
}))

export default config
