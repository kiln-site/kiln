// The one hop to the AOT image, as CI runs it inside a Docker-in-Docker
// daemon of its own, never a host's:
//
//   node scripts/relay-aot/update-path.mjs <node-image> <aot-image>
//
// A Relay from the Node image runs on that daemon. The AOT image's updater
// is started as the last Node release starts it, by `dist/src/updater.mjs`
// with the image's entrypoint, and must replace that Relay with a healthy
// one from the AOT image. Everything it starts is removed, however it ends.
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const [nodeImage, aotImage] = process.argv.slice(2)
if (!nodeImage || !aotImage) {
  console.error(
    "Usage: node scripts/relay-aot/update-path.mjs <node-image> <aot-image>"
  )
  process.exit(2)
}
const run = promisify(execFile)
const docker = async (...args) => {
  const { stdout } = await run("docker", args, {
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout.trim()
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const relay = "kiln-update-smoke"
const volume = "kiln-update-smoke-data"
const updater = "kiln-update-smoke-updater"
const batchId = "smoke"
const operationId = "smoke-relay"

const waitHealthy = async (name, image) => {
  for (let waited = 0; waited < 180; waited += 2) {
    const state = await docker(
      "inspect",
      "--format",
      "{{.Image}} {{.State.Status}} {{.State.Health.Status}}",
      name
    ).catch(() => "")
    if (state === `${image} running healthy`) return
    await sleep(2_000)
  }
  throw new Error(
    `${name} didn't become healthy on ${image}:\n${await docker("logs", "--tail", "40", name).catch((error) => String(error))}`
  )
}
const writeData = (path, value) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      "docker",
      [
        "run",
        "--rm",
        "--interactive",
        "--volume",
        `${volume}:/data`,
        "busybox:1.37",
        "sh",
        "-c",
        `mkdir -p /data/updates && cat > ${path}`,
      ],
      (error) => (error ? reject(error) : resolve())
    )
    child.stdin.end(JSON.stringify(value))
  })

let failed = false
try {
  const nodeId = await docker(
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    nodeImage
  )
  const aotId = await docker(
    "image",
    "inspect",
    "--format",
    "{{.Id}}",
    aotImage
  )
  await docker("volume", "create", volume)
  await docker(
    "run",
    "--detach",
    "--name",
    relay,
    "--volume",
    "/var/run/docker.sock:/var/run/docker.sock",
    "--volume",
    `${volume}:/data`,
    "--env",
    "KILN_RELAY_HOST=127.0.0.1",
    nodeImage
  )
  await waitHealthy(relay, nodeId)
  console.log(`ok   the Relay is healthy on ${nodeImage}`)

  // What the Relay records before it starts the updater.
  await writeData(`/data/updates/${operationId}.json`, {
    batchId,
    component: "relay",
    error: null,
    finishedAt: null,
    id: operationId,
    previousImage: nodeId,
    requestedImage: aotId,
    startedAt: new Date().toISOString(),
    status: "running",
    targetContainer: relay,
    targetReference: "kiln-update-smoke:target",
    version: "smoke",
  })
  await writeData(`/data/updates/${batchId}.batch.json`, {
    id: batchId,
    operationIds: [operationId],
  })
  await docker(
    "run",
    "--detach",
    "--name",
    updater,
    "--volumes-from",
    relay,
    "--env",
    "KILN_UPDATE_DATA_DIR=/data/updates",
    "--env",
    `KILN_UPDATE_BATCH_ID=${batchId}`,
    "--label",
    "io.kiln.update-helper=true",
    "--no-healthcheck",
    aotImage,
    "dist/src/updater.mjs"
  )
  const code = await docker("wait", updater)
  const operation = JSON.parse(
    await docker(
      "run",
      "--rm",
      "--volume",
      `${volume}:/data`,
      "busybox:1.37",
      "cat",
      `/data/updates/${operationId}.json`
    )
  )
  if (code !== "0" || operation.status !== "succeeded") {
    throw new Error(
      `The updater exited ${code} with the operation ${operation.status}: ${operation.error}\n${await docker("logs", updater)}`
    )
  }
  await waitHealthy(relay, aotId)
  console.log(
    `ok   the updater replaced it with a healthy Relay on ${aotImage}`
  )
} catch (error) {
  failed = true
  console.log(`FAIL ${error.message ?? error}`)
} finally {
  const leftovers = await docker(
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `name=${relay}`
  ).catch(() => "")
  for (const id of leftovers.split("\n").filter(Boolean)) {
    await docker("rm", "--force", "--volumes", id).catch(() => {})
  }
  await docker("volume", "rm", "--force", volume).catch(() => {})
  await docker("image", "rm", "kiln-update-smoke:target").catch(() => {})
}
process.exit(failed ? 1 : 0)
