import { globSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"

import { Effect, Result } from "effect"
import {
  defineConfig,
  isRunnableDevEnvironment,
  lazyPlugins,
  loadEnv,
} from "vite-plus"
import type { Plugin } from "vite-plus"
import { devtools } from "@tanstack/devtools-vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

import { emailTheme } from "./scripts/email-theme"

const repositoryRoot = resolve(import.meta.dirname, "../..")
const release = JSON.parse(
  readFileSync(resolve(repositoryRoot, "release.json"), "utf8")
) as { releaseLine: string }
const contractsSource = resolve(
  repositoryRoot,
  "packages/contracts/src/index.ts"
)
const hearthStylesheet = resolve(
  repositoryRoot,
  "packages/ui/src/styles/globals.css"
)
const brandingDirectory = resolve(import.meta.dirname, "src/assets/branding")
const reactScanShim = resolve(
  import.meta.dirname,
  "node_modules/react-scan/dist/rsc-shim.mjs"
)
// Baked into the server bundle as telemetry defaults; see packages/telemetry.
const telemetryEnvironment = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_LOGS_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_TRACES_EXPORTER",
  "OTEL_TRACES_SAMPLER_ARG",
]

const testFiles = [
  "src/**/*.test.ts",
  "src/**/*.test.tsx",
  "scripts/**/*.test.mjs",
  "keyring.test.mjs",
]
// The test files with a real-MySQL suite, found by what they call, so a new
// suite lands in the right project unasked.
const mysqlTests = () =>
  globSync(testFiles, { cwd: import.meta.dirname }).filter((file) =>
    readFileSync(resolve(import.meta.dirname, file), "utf8").includes(
      "describeMysql("
    )
  )

const config = defineConfig(({ command, mode }) => {
  // Only tests need them, and finding them reads every test file.
  const mysqlTestFiles = mode === "test" ? mysqlTests() : []
  const sourceCommit = resolveBuildCommit()
  const buildCommit = command === "serve" ? "" : sourceCommit
  const reactScanEnabled =
    command === "serve" &&
    (process.env.VITE_REACT_SCAN ??
      loadEnv(mode, repositoryRoot, "VITE_REACT_SCAN").VITE_REACT_SCAN) ===
      "true"

  return {
    run: {
      tasks: {
        build: {
          command: [
            "vp build",
            "node scripts/normalize-build-assets.mjs",
            "node scripts/compress-build-assets.mjs",
          ],
          dependsOn: [{ task: "build", from: "dependencies" }],
          cache: {
            env: [
              "COMMIT_SHA",
              "GITHUB_SHA",
              "KILN_BUILD_SHA",
              "KILN_VERSION",
              "OTEL_*",
              "SOURCE_COMMIT",
            ],
          },
        },
        // The tests that need no database; `pnpm verify hearth` runs those
        // on real MySQL. Tests read the workspace packages' source, so
        // nothing is built for them first.
        test: {
          command: "vp test run --project unit",
        },
        typecheck: {
          command: "node ../../scripts/typecheck.mjs",
          dependsOn: [{ task: "build", from: "dependencies" }],
        },
      },
    },
    define: {
      "import.meta.env.VITE_REACT_SCAN": JSON.stringify(reactScanEnabled),
      "import.meta.env.VITE_KILN_BUILD_SHA": JSON.stringify(buildCommit),
      "import.meta.env.VITE_KILN_SOURCE_SHA": JSON.stringify(sourceCommit),
      "import.meta.env.VITE_KILN_VERSION": JSON.stringify(
        process.env.KILN_VERSION?.trim() || release.releaseLine
      ),
      // Release images pass their version; development and local builds
      // report the bare release line instead.
      "import.meta.env.VITE_KILN_RELEASE_BUILD": JSON.stringify(
        Boolean(process.env.KILN_VERSION?.trim())
      ),
      // Hearth's colors as hex for emails; see scripts/email-theme.ts.
      __KILN_EMAIL_THEME__: JSON.stringify(emailTheme(hearthStylesheet)),
      // Not under import.meta.env: that object reaches browser bundles.
      __KILN_TELEMETRY_DEFAULTS__: JSON.stringify(
        Object.fromEntries(
          telemetryEnvironment.map((name) => [
            name,
            process.env[name]?.trim() ?? "",
          ])
        )
      ),
    },
    envDir: "../..",
    resolve: {
      // The toolbar still loads and instruments React with enabled: false.
      // Keep it off the startup path unless explicitly profiling in dev.
      alias: [
        ...(command === "serve"
          ? [{ find: /^@workspace\/contracts$/, replacement: contractsSource }]
          : []),
        ...(reactScanEnabled
          ? []
          : [{ find: /^react-scan$/, replacement: reactScanShim }]),
      ],
      tsconfigPaths: true,
    },
    environments: {
      client: {
        build: {
          rolldownOptions: {
            output: {
              // Every page needs the modules the client entry imports, which
              // Rolldown otherwise spreads over a few hundred small files.
              // Grouped into a few dozen, they compress about a tenth smaller
              // and preload in far fewer requests. Route chunks stay apart,
              // so hovering a link still preloads just that page.
              //
              // Libraries change far less often than Hearth, so they have
              // files of their own, which browsers keep across releases. A
              // file is named for its content, which includes the names of
              // the files it imports, so a library's file changes with
              // every release if it imports one of Hearth's. TanStack Start
              // imports Hearth's routes, and Effect's Config has Kiln's
              // version built in, from `import.meta.env`; those stay with
              // Hearth's own code, with what imports them.
              codeSplitting: {
                groups: [
                  startupLibraries(
                    "react",
                    /node_modules\/(react|react-dom|scheduler)\//
                  ),
                  startupLibraries(
                    "effect",
                    /node_modules\/effect\/dist\/(?!Config|observability\/)/
                  ),
                  startupLibraries(
                    "vendor",
                    /node_modules\/(?!\.pnpm\/|effect\/|@tanstack\/(react-start|start-))|vite\/preload-helper/
                  ),
                  { name: "startup", tags: ["$initial"], maxSize: 800_000 },
                ],
              },
              // Grouping moves modules out of the chunks that import them.
              // Without this, some would run before what they depend on, and
              // a page would render but never become interactive.
              strictExecutionOrder: true,
            },
          },
        },
      },
      ssr: {
        build: {
          rolldownOptions: {
            // Vite leaves server output unminified. Minified, the server
            // bundle is about a third smaller and an idle Hearth holds about
            // 12 MB less. Names stay unmangled, so stack traces still name
            // their functions, and keepNames holds every function's and
            // class's `name`, which bundled libraries compare at runtime.
            output: { keepNames: true, minify: { mangle: false } },
          },
        },
      },
    },
    ssr: {
      external: ["better-sqlite3", "pg", "tedious"],
      ...(command === "serve" ? {} : { noExternal: true }),
    },
    // Browser errors remain available in devtools and the collaborative preview.
    // Forwarding them back through Vite can recursively re-forward its own output.
    server: {
      allowedHosts: developmentHosts(),
      forwardConsole: false,
      host: "0.0.0.0",
    },
    plugins: lazyPlugins(() => [
      relayControlUpgrades(),
      webAppManifest(),
      browserContractsByModule(),
      devtools(),
      tailwindcss(),
      // __root links the global stylesheet directly. The only side-effect
      // CSS is xterm's client-only terminal; crawling the route graph for SSR
      // styles adds an empty, render-blocking request to fresh dev loads.
      tanstackStart({ dev: { ssrStyles: { enabled: false } } }),
      viteReact(),
    ]),
    test: {
      // Two projects, so CI can run each where it fits: `mysql` holds the
      // files with a real-MySQL suite (src/test/database.ts), `unit` the
      // rest, which need no database. Together they are every test.
      projects: [
        {
          extends: true,
          test: { name: "unit", include: testFiles, exclude: mysqlTestFiles },
        },
        {
          extends: true,
          test: {
            name: "mysql",
            include: mysqlTestFiles,
            globalSetup: ["src/test/global-setup.ts"],
          },
        },
      ],
      setupFiles: ["src/test/setup.ts"],
      // Worker threads start faster than forked processes.
      pool: "threads",
      // These only catch hangs. Tests share the box's MySQL with every other
      // stack and test run, so the same test can take many times as long
      // while they're busy, and copying a fresh per-worker database most of
      // all.
      testTimeout: 60_000,
      hookTimeout: 300_000,
    },
  }
})

export default config

// The startup modules matching `test`, without what they import, which
// Rolldown would otherwise move along with them. The first group to match a
// module gets it.
function startupLibraries(name: string, test: RegExp) {
  return {
    name,
    test,
    includeDependenciesRecursively: false,
    tags: ["$initial" as const],
  }
}

function resolveBuildCommit(): string {
  const configured = [
    process.env.KILN_BUILD_SHA,
    process.env.GITHUB_SHA,
    process.env.COMMIT_SHA,
    process.env.SOURCE_COMMIT,
  ]
    .find((value) => value?.trim())
    ?.trim()

  if (configured) return configured

  return Result.getOrElse(
    Result.try(() => {
      const head = readFileSync(
        resolve(repositoryRoot, ".git/HEAD"),
        "utf8"
      ).trim()
      if (!head.startsWith("ref: ")) return head

      const reference = head.slice(5)
      return Result.getOrElse(
        Result.try(() =>
          readFileSync(
            resolve(repositoryRoot, `.git/${reference}`),
            "utf8"
          ).trim()
        ),
        () => {
          const packedReferences = readFileSync(
            resolve(repositoryRoot, ".git/packed-refs"),
            "utf8"
          )
          return (
            packedReferences
              .split("\n")
              .find((line) => line.endsWith(` ${reference}`))
              ?.split(" ")[0] ?? ""
          )
        }
      )
    }),
    () => ""
  )
}

// Emits /manifest.json with content-hashed icon URLs so installed apps and
// mobile browsers pick up logo changes instead of keeping a cached icon path.
// Maskable icons keep the logo inside the safe zone, so launchers that crop
// to a circle or squircle don't clip it; the others fill the whole square.
function webAppManifest(): Plugin {
  const icons = [
    { file: "app-icon-192.png", sizes: "192x192", purpose: "any" },
    { file: "app-icon-512.png", sizes: "512x512", purpose: "any" },
    {
      file: "app-icon-maskable-192.png",
      sizes: "192x192",
      purpose: "maskable",
    },
    {
      file: "app-icon-maskable-512.png",
      sizes: "512x512",
      purpose: "maskable",
    },
  ]
  const manifest = (iconUrl: (file: string) => string) =>
    JSON.stringify({
      id: "/",
      short_name: "Kiln",
      name: "Kiln — The panel for everything.",
      description: "Run game servers, apps, and databases on your own Relays.",
      icons: icons.map(({ file, ...icon }) => ({
        src: iconUrl(file),
        type: "image/png",
        ...icon,
      })),
      start_url: "/",
      scope: "/",
      display: "standalone",
      theme_color: "#e9842b",
      background_color: "#181515",
    })

  return {
    name: "kiln:web-app-manifest",
    configureServer(server) {
      server.middlewares.use("/manifest.json", (_request, response) => {
        response.setHeader("Content-Type", "application/json")
        response.end(manifest((file) => `/src/assets/branding/${file}`))
      })
    },
    generateBundle() {
      if (this.environment.name !== "client") return
      const fileNames = new Map(
        icons.map(({ file }) => [
          file,
          this.getFileName(
            this.emitFile({
              type: "asset",
              name: file,
              source: readFileSync(resolve(brandingDirectory, file)),
            })
          ),
        ])
      )
      this.emitFile({
        type: "asset",
        fileName: "manifest.json",
        source: manifest((file) => `/${fileNames.get(file)}`),
      })
    },
  }
}

// Browser code imports each contract from its module, as
// `@workspace/contracts/instance-id`. The package's root re-exports every
// module, and a page that imports it builds every schema in the package
// before it runs, so a client build that includes it fails.
function browserContractsByModule(): Plugin {
  return {
    name: "kiln:browser-contracts-by-module",
    generateBundle(_options, bundle) {
      if (this.environment.name !== "client") return
      const included = Object.values(bundle).some(
        (output) =>
          output.type === "chunk" &&
          Object.keys(output.modules).some(
            (id) => id.split("?")[0] === contractsSource
          )
      )
      if (!included) return
      const importers = (this.getModuleInfo(contractsSource)?.importers ?? [])
        .filter((id) => !id.startsWith(dirname(contractsSource)))
        .map((id) => relative(import.meta.dirname, id))
        .join(", ")
      this.error(
        `Browser code imports @workspace/contracts: ${importers}. Import from the module that defines each value instead, as @workspace/contracts/instance-id.`
      )
    },
  }
}

// In development, Relays dialing Hearth (lib/relay-control-dial.server.ts)
// reach it through Vite's server, as they do through serve.mjs once built.
// The handler loads in the SSR environment's runner, beside the app's own
// modules, so it shares their Relay connections.
function relayControlUpgrades(): Plugin {
  return {
    name: "kiln:relay-control-upgrades",
    configureServer(server) {
      server.httpServer?.on("upgrade", (request, socket, head) => {
        const desktop = request.url?.startsWith("/desktop-client/ws")
        if (
          !desktop &&
          !request.url?.startsWith("/api/relays/control") &&
          !request.url?.startsWith("/api/relays/tunnel")
        ) {
          return
        }
        const environment = server.environments.ssr
        if (!environment || !isRunnableDevEnvironment(environment)) {
          socket.destroy()
          return
        }
        // Hearth's entry first, as serve.mjs loads it: it reads Kiln's
        // settings before anything of Hearth's runs with them.
        const load = <Module>(path: string) =>
          environment.runner
            .import("/src/server.ts")
            .then(() => environment.runner.import<Module>(path))
        if (desktop) {
          Effect.runFork(
            Effect.tryPromise(() =>
              load<typeof import("./src/lib/relay-desktop.server")>(
                "/src/lib/relay-desktop.server.ts"
              )
            ).pipe(
              Effect.match({
                onFailure: () => socket.destroy(),
                onSuccess: (module) => {
                  if (!module.handleDesktopUpgrade(request, socket, head)) {
                    socket.destroy()
                  }
                },
              })
            )
          )
          return
        }
        Effect.runFork(
          Effect.tryPromise(() =>
            load<typeof import("./src/lib/relay-control-dial.server")>(
              "/src/lib/relay-control-dial.server.ts"
            )
          ).pipe(
            Effect.match({
              onFailure: (cause) => {
                server.config.logger.error(
                  `Couldn't take a Relay's control connection: ${String(cause)}`
                )
                socket.destroy()
              },
              onSuccess: (module) => {
                if (!module.handleRelayControlUpgrade(request, socket, head)) {
                  socket.destroy()
                }
              },
            })
          )
        )
      })
    },
  }
}

function developmentHosts(): Array<string> {
  const hosts = new Set(["localhost", "hearth.hearth.orb.local"])
  const configured = process.env.KILN_URL?.trim()
  if (!configured) return [...hosts]
  Result.try(() => {
    hosts.add(new URL(configured).hostname)
  })
  // Application startup reports the invalid KILN_URL with more context.
  return [...hosts]
}
