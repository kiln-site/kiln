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
const runtime = target === platform ? undefined : await fetchBun(target.name)
run([
  process.execPath,
  "build",
  join(root, "src", "main.ts"),
  "--target",
  ...(runtime
    ? [`bun-${target.name}`, "--compile-executable-path", runtime]
    : ["bun"]),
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
if (runtime) await rm(runtime)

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

/**
 * Another platform's build of this Bun. Bun would download it by itself, but
 * without a retry or a check; this is the package the lockfile pins.
 */
async function fetchBun(name) {
  const bun = `bun-${name.replace("arm64", "aarch64")}`
  const lockfile = await readFile(
    join(repositoryRoot, "pnpm-lock.yaml"),
    "utf8"
  )
  const integrity = lockfile
    .split(
      `'@oven/${bun}@${Bun.version}':\n    resolution: {integrity: sha512-`
    )[1]
    ?.split("}")[0]
  if (!integrity)
    throw new Error(`pnpm-lock.yaml doesn't pin ${bun}@${Bun.version}`)
  return fetchExecutable(
    `https://registry.npmjs.org/@oven/${bun}/-/${bun}-${Bun.version}.tgz`,
    "sha512",
    Buffer.from(integrity, "base64").toString("hex"),
    `package/bin/${binaryName.replace("kiln", "bun")}`
  )
}

/** Signs as `codesign` does, with a pinned release of an open-source port. */
async function signOnLinux(executable, entitlements) {
  if (process.arch !== "x64")
    throw new Error("Signing for macOS on Linux needs an x64 machine")
  const name = "apple-codesign-0.29.0-x86_64-unknown-linux-musl"
  const rcodesign = await fetchExecutable(
    `https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign%2F0.29.0/${name}.tar.gz`,
    "sha256",
    "dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002",
    `${name}/rcodesign`
  )
  run([
    rcodesign,
    "sign",
    "--binary-identifier",
    "kiln",
    "--entitlements-xml-file",
    entitlements,
    executable,
  ])
  await rm(rcodesign)
}

/** Extracts one file of a checksummed archive into `dist`. */
async function fetchExecutable(url, algorithm, checksum, member) {
  const archive = join(dist, "download.tar.gz")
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
    url,
  ])
  const digest = createHash(algorithm)
    .update(await readFile(archive))
    .digest("hex")
  if (digest !== checksum)
    throw new Error(`${url} has an unexpected checksum: ${digest}`)
  const path = member.split("/")
  run([
    "tar",
    "-xzf",
    archive,
    "-C",
    dist,
    `--strip-components=${path.length - 1}`,
    member,
  ])
  await rm(archive)
  return join(dist, path.at(-1))
}
