import { copyFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import {
  binaryName,
  defaultUrl,
  dist,
  gitRepository,
  platform,
  platforms,
  root,
  repositoryRoot,
  version,
} from "./distribution.mjs"

// `build <platform>` compiles for another architecture of this machine's OS.
// Another OS would need its own executable name, and only macOS can sign for
// macOS.
const requested = process.argv[2]
const target = requested
  ? platforms.find((entry) => entry.name === requested)
  : platform
if (requested && target?.os !== process.platform)
  throw new Error(`Can't build ${requested} on ${process.platform}`)

await rm(dist, { force: true, recursive: true })
await mkdir(dist, { recursive: true })
const outfile = join(dist, binaryName)
const result = Bun.spawnSync([
  process.execPath,
  "build",
  join(root, "src", "main.ts"),
  "--target",
  // Bun downloads its own runtime of the same version for another platform.
  target === platform ? "bun" : `bun-${target.name}`,
  "--outfile",
  outfile,
  "--external",
  "cpu-features",
  "--minify",
  "--sourcemap=linked",
  "--define",
  `process.env.KILN_VERSION=${JSON.stringify(process.env.KILN_VERSION?.trim() ? version : "")}`,
  "--define",
  `process.env.KILN_CLI_DEFAULT_URL=${JSON.stringify(defaultUrl)}`,
  "--define",
  `process.env.KILN_GIT_REPO=${JSON.stringify(gitRepository)}`,
  "--compile",
])
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
if (!result.success) process.exit(result.exitCode)

if (process.platform === "darwin") {
  const signing = Bun.spawnSync([
    "codesign",
    "--entitlements",
    join(root, "entitlements.plist"),
    "--deep",
    "--sign",
    "-",
    outfile,
    "--force",
  ])
  if (!signing.success) {
    process.stderr.write(signing.stderr)
    process.exit(signing.exitCode)
  }
}
await Promise.all([
  copyFile(join(root, "README.md"), join(dist, "README.md")),
  copyFile(join(repositoryRoot, "LICENSE"), join(dist, "LICENSE")),
  copyFile(
    join(repositoryRoot, "COMMERCIAL_LICENSE.md"),
    join(dist, "COMMERCIAL_LICENSE.md")
  ),
])
