// Smoke test of the Relay's AOT image, as CI runs it:
//
//   node scripts/relay-aot/smoke.mjs <image>
//
// The Relay boots against a fake Docker API served from a socket here, never
// a real daemon, and must become healthy with sharp loaded. Each role then
// runs in a container of its own far enough to show it's that role's code,
// the database browser's worker reads and writes SQLite, and the path the
// last Node release starts the updater by still runs it. Everything it
// starts is removed, however it ends.
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const image = process.argv[2]
if (!image) {
  console.error("Usage: node scripts/relay-aot/smoke.mjs <image>")
  process.exit(2)
}
const here = dirname(fileURLToPath(import.meta.url))
// The Bun the image was compiled with runs the worker's parent process.
const bun = /^FROM (oven\/bun\S+) AS aot-build$/mu.exec(
  readFileSync(join(here, "../../apps/relay/Dockerfile"), "utf8")
)?.[1]
if (!bun) throw new Error("The Dockerfile names no Bun image for aot-build")
const run = promisify(execFile)
const docker = (...args) =>
  run("docker", args, { maxBuffer: 16 * 1024 * 1024 }).then(
    ({ stdout, stderr }) => ({ code: 0, output: `${stdout}${stderr}` }),
    (error) => ({
      code: error.code ?? 1,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    })
  )
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const work = mkdtempSync(join(tmpdir(), "kiln-aot-smoke-"))
const suffix = randomBytes(4).toString("hex")
const relay = `kiln-aot-smoke-${suffix}`
const containers = [relay]

// Answers what the Relay asks of Docker at startup with an empty daemon.
const fakeDocker = createServer((request, response) => {
  const path = (request.url ?? "").replace(/^\/v[\d.]+/u, "").split("?")[0]
  response.setHeader("content-type", "application/json")
  response.setHeader("api-version", "1.47")
  const json = (value) => response.end(JSON.stringify(value))
  if (path === "/_ping") return response.end("OK")
  // Kept open, as Docker's event stream is.
  if (path === "/events") return response.writeHead(200)
  if (path === "/version") {
    return json({
      ApiVersion: "1.47",
      Arch: process.arch === "arm64" ? "arm64" : "amd64",
      MinAPIVersion: "1.24",
      Os: "linux",
      Version: "27.5.1",
    })
  }
  if (path === "/info") {
    return json({
      CgroupVersion: "2",
      DockerRootDir: "/var/lib/docker",
      Driver: "overlay2",
      ID: "smoke",
      MemTotal: 8e9,
      NCPU: 4,
      Name: "smoke",
      OperatingSystem: "smoke",
      ServerVersion: "27.5.1",
      Swarm: { LocalNodeState: "inactive" },
    })
  }
  if (
    request.method === "GET" &&
    /^\/(?:containers|images|networks|volumes)\/json$|^\/(?:networks|containers|images|plugins)$/u.test(
      path
    )
  ) {
    return json([])
  }
  if (request.method === "POST" && path === "/networks/create") {
    return json({ Id: "smoke" })
  }
  if (path === "/volumes") return json({ Volumes: [], Warnings: [] })
  if (path === "/system/df") {
    return json({ BuildCache: [], Containers: [], Images: [], Volumes: [] })
  }
  response.statusCode = 404
  json({ message: "Not in the smoke test's fake Docker" })
})

const checks = []
const check = async (name, test) => {
  const result = await test().then(
    () => null,
    (error) => error
  )
  checks.push({ name, ok: result === null })
  console.log(`${result === null ? "ok  " : "FAIL"} ${name}`)
  if (result) console.log(`     ${String(result.message ?? result)}`)
}
const expectOutput = async (name, args, pattern, expectedCode) => {
  await check(name, async () => {
    const { code, output } = await docker(
      "run",
      "--rm",
      "--network",
      "none",
      ...args
    )
    if (
      !pattern.test(output) ||
      (expectedCode !== undefined && code !== expectedCode)
    ) {
      throw new Error(
        `exit ${code}: ${output.trim().split("\n").slice(-5).join(" | ")}`
      )
    }
  })
}

try {
  const socketDirectory = join(work, "run")
  await run("mkdir", ["-p", socketDirectory])
  chmodSync(socketDirectory, 0o777)
  await new Promise((resolve) =>
    fakeDocker.listen(join(socketDirectory, "docker.sock"), resolve)
  )
  chmodSync(join(socketDirectory, "docker.sock"), 0o777)

  await check("the Relay becomes healthy", async () => {
    const started = await docker(
      "run",
      "--detach",
      "--name",
      relay,
      "--volume",
      `${socketDirectory}:/var/run`,
      image
    )
    if (started.code !== 0) throw new Error(started.output)
    for (let waited = 0; waited < 120; waited += 2) {
      const { output } = await docker(
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.Health.Status}}",
        relay
      )
      if (output.trim() === "running healthy") return
      if (!output.startsWith("running")) break
      await sleep(2_000)
    }
    const { output } = await docker("logs", "--tail", "40", relay)
    throw new Error(`It didn't become healthy. Its last lines:\n${output}`)
  })

  await check("the Relay loaded sharp's libvips", async () => {
    const { code, output } = await docker(
      "run",
      "--rm",
      "--pid",
      `container:${relay}`,
      "busybox:1.37",
      "grep",
      "-c",
      "libvips",
      "/proc/1/maps"
    )
    if (code !== 0) throw new Error(`Not mapped: ${output.trim()}`)
  })

  await expectOutput(
    "backup-password reads its arguments",
    [image, "backup-password"],
    /Usage: kiln-relay backup-password/u
  )
  await expectOutput(
    "replace checks its container",
    [image, "replace"],
    /^kiln: /mu
  )
  await expectOutput(
    "dist/src/replace-relay.mjs runs replace, as the installer starts it",
    [image, "dist/src/replace-relay.mjs"],
    /^kiln: /mu
  )
  await expectOutput(
    "updater asks for its batch",
    [image, "updater"],
    /KILN_UPDATE_DATA_DIR is required/u
  )
  // Remove with the alias in src/kiln-relay.ts.
  await expectOutput(
    "dist/src/updater.mjs runs the updater",
    [image, "dist/src/updater.mjs"],
    /KILN_UPDATE_DATA_DIR is required/u
  )
  await expectOutput(
    "tar-restore-helper checks its step",
    [image, "tar-restore-helper", "install", ""],
    /Invalid staging folder/u
  )
  await expectOutput(
    "host-files-helper runs its mount",
    [image, "host-files-helper"],
    /Could not record the host files mount/u
  )
  await expectOutput(
    "security-inventory-helper inventories with Syft",
    [
      "--env",
      "KILN_SECURITY_SYFT=/usr/local/bin/syft",
      "--env",
      "KILN_SECURITY_OUTPUT=/tmp/inventory.json.gz",
      "--env",
      "KILN_SECURITY_MAX_BYTES=16777216",
      "--env",
      "SYFT_CHECK_FOR_APP_UPDATE=false",
      image,
      "security-inventory-helper",
      "scan",
      "dir:/etc",
      "--override-default-catalogers",
      "os",
      "--source-name",
      "smoke",
    ],
    /[\s\S]*/u,
    0
  )

  await check(
    "the database browser's worker reads and writes SQLite",
    async () => {
      const holder = `kiln-aot-smoke-copy-${suffix}`
      containers.push(holder)
      const created = await docker("create", "--name", holder, image)
      if (created.code !== 0) throw new Error(created.output)
      const copied = await docker(
        "cp",
        `${holder}:/usr/local/bin/kiln-relay`,
        join(work, "kiln-relay")
      )
      if (copied.code !== 0) throw new Error(copied.output)
      const { code, output } = await docker(
        "run",
        "--rm",
        "--network",
        "none",
        "--volume",
        `${join(work, "kiln-relay")}:/kiln-relay:ro`,
        "--volume",
        `${here}:/smoke:ro`,
        bun,
        "bun",
        "/smoke/database-worker.mjs",
        "/kiln-relay"
      )
      if (code !== 0) throw new Error(output.trim())
    }
  )
} finally {
  await Promise.all(containers.map((name) => docker("rm", "--force", name)))
  fakeDocker.close()
  rmSync(work, { force: true, recursive: true })
}

const failed = checks.filter((entry) => !entry.ok)
console.log(
  failed.length === 0
    ? `All ${checks.length} checks passed`
    : `${failed.length} of ${checks.length} checks failed`
)
process.exit(failed.length === 0 ? 0 : 1)
