import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { Result } from "effect"
import { defineConfig } from "vite-plus"

const repositoryRoot = resolve(import.meta.dirname, "../..")
const buildCommit = resolveBuildCommit()
const release = JSON.parse(
  readFileSync(resolve(repositoryRoot, "release.json"), "utf8")
) as { releaseLine: string }
const buildVersion = process.env.KILN_VERSION?.trim() || release.releaseLine
// Baked as telemetry defaults; see packages/telemetry.
const telemetryEnvironment = [
  "OTEL_EXPORTER_OTLP_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_LOGS_EXPORTER",
  "OTEL_METRICS_EXPORTER",
  "OTEL_RESOURCE_ATTRIBUTES",
  "OTEL_TRACES_EXPORTER",
  "OTEL_TRACES_SAMPLER_ARG",
]

export default defineConfig({
  pack: {
    define: {
      "import.meta.env.KILN_BUILD_SHA": JSON.stringify(buildCommit),
      "import.meta.env.KILN_VERSION": JSON.stringify(buildVersion),
      // Release images pass their version; local builds report the bare
      // release line instead.
      "import.meta.env.KILN_RELEASE_BUILD": JSON.stringify(
        Boolean(process.env.KILN_VERSION?.trim())
      ),
      // Kept out of import.meta.env, matching Hearth, where that object
      // reaches browser bundles.
      __KILN_TELEMETRY_DEFAULTS__: JSON.stringify(
        Object.fromEntries(
          telemetryEnvironment.map((name) => [
            name,
            process.env[name]?.trim() ?? "",
          ])
        )
      ),
    },
    deps: {
      // tsdown <0.23 compatibility: resolve external dependency subpaths.
      // Remove to preserve subpath imports as written (the new default).
      // https://tsdown.dev/options/dependencies#deps-resolvedepsubpath
      resolveDepSubpath: true,
      // Bundle the workspace packages and Effect while the other production
      // dependencies stay in the separately cached runtime layer. Effect is
      // written to be tree-shaken: loaded whole from node_modules, its barrel
      // evaluates every module it re-exports, about 7 MB of code. Its SQLite
      // driver is bundled with it so nothing loads a second copy of Effect.
      alwaysBundle: [
        "@workspace/contracts",
        "@workspace/contracts/schedules",
        "@workspace/contracts/settings",
        "@workspace/operations",
        "@workspace/telemetry",
        "@workspace/telemetry/process-memory",
        "effect",
        /^effect\//,
        "@effect/sql-sqlite-node",
      ],
      onlyBundle: ["@effect/sql-sqlite-node", "cron-parser", "effect", "luxon"],
    },
    // Named so outputs keep their dist/src paths: older Relays start
    // dist/src/updater.mjs from a new image during self-update. The rest
    // run as roles of src/kiln-relay.
    entry: {
      "src/kiln-relay": "src/kiln-relay.ts",
      "src/index": "src/index.ts",
      "src/updater": "src/updater.ts",
      "src/backup-password": "src/backup-password.ts",
      "src/replace-relay": "src/replace-relay.ts",
      "src/host-files-helper": "src/host-files-helper.ts",
      "src/security-inventory-helper": "src/security-inventory-helper.ts",
      "src/tar-restore-helper": "src/tar-restore-helper.ts",
      "src/database-browser-worker": "src/database-browser-worker.ts",
    },
    format: "esm",
    minify: true,
    outDir: "dist",
    platform: "node",
    sourcemap: true,
    target: "node24",
  },
  run: {
    tasks: {
      build: {
        command: "vp pack",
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
      // Tests read the workspace packages' source, so nothing is built for
      // them first.
      test: "vp test run",
      typecheck: {
        command: "node ../../scripts/typecheck.mjs",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    // Only catches hangs: tests here do real file and archive work, which a
    // busy box slows many times over.
    testTimeout: 60_000,
  },
})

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
