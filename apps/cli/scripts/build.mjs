import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, rm } from "node:fs/promises"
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

// `build <platform>` compiles for another architecture of this machine's OS, or
// on Linux for macOS.
const requested = process.argv[2]
const target = requested
  ? platforms.find((entry) => entry.name === requested)
  : platform
const targetOs = requested ? target?.os : process.platform
if (
  targetOs !== process.platform &&
  !(targetOs === "darwin" && process.platform === "linux")
)
  throw new Error(`Can't build ${requested} on ${process.platform}`)

await rm(dist, { force: true, recursive: true })
await mkdir(dist, { recursive: true })
const outfile = join(dist, binaryName)
run([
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

if (targetOs === "darwin") {
  const entitlements = join(root, "entitlements.plist")
  if (process.platform === "darwin")
    run([
      "codesign",
      "--entitlements",
      entitlements,
      "--deep",
      "--sign",
      "-",
      outfile,
      "--force",
    ])
  else await signOnLinux(outfile, entitlements)
}
await Promise.all([
  copyFile(join(root, "README.md"), join(dist, "README.md")),
  copyFile(join(repositoryRoot, "LICENSE"), join(dist, "LICENSE")),
  copyFile(
    join(repositoryRoot, "COMMERCIAL_LICENSE.md"),
    join(dist, "COMMERCIAL_LICENSE.md")
  ),
])

function run(command) {
  const result = Bun.spawnSync(command)
  process.stdout.write(result.stdout)
  process.stderr.write(result.stderr)
  if (!result.success) process.exit(result.exitCode || 1)
}

/** Signs as `codesign` does, with a pinned release of an open-source port. */
async function signOnLinux(executable, entitlements) {
  if (process.arch !== "x64")
    throw new Error("Signing for macOS on Linux needs an x64 machine")
  const tag = "apple-codesign/0.29.0"
  const name = "apple-codesign-0.29.0-x86_64-unknown-linux-musl"
  const sha256 =
    "dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002"
  const archive = join(dist, "rcodesign.tar.gz")
  run([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--retry",
    "5",
    "--retry-all-errors",
    "--output",
    archive,
    `https://github.com/indygreg/apple-platform-rs/releases/download/${encodeURIComponent(tag)}/${name}.tar.gz`,
  ])
  const digest = createHash("sha256")
    .update(await readFile(archive))
    .digest("hex")
  if (digest !== sha256)
    throw new Error(`Unexpected rcodesign download: ${digest}`)
  run([
    "tar",
    "-xzf",
    archive,
    "-C",
    dist,
    "--strip-components=1",
    `${name}/rcodesign`,
  ])
  const rcodesign = join(dist, "rcodesign")
  run([
    rcodesign,
    "sign",
    "--binary-identifier",
    "kiln",
    "--entitlements-xml-file",
    entitlements,
    executable,
  ])
  await Promise.all([rm(archive), rm(rcodesign)])
}
