import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Effect } from "effect"
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test"

import { DockerEngine } from "./docker-engine.js"
import { fakeDocker } from "./test/docker.js"

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kiln-docker-config-"))
  vi.stubEnv("DOCKER_CONFIG", directory)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  fakeDocker.reset()
  await rm(directory, { force: true, recursive: true })
})

async function pull(...images: Array<string>) {
  const engine = new DockerEngine(await fakeDocker.listen())
  for (const image of images) await Effect.runPromise(engine.pullImage(image))
}

function login(auths: Record<string, unknown>) {
  return writeFile(join(directory, "config.json"), JSON.stringify({ auths }))
}

const basic = (username: string, password: string) =>
  Buffer.from(`${username}:${password}`).toString("base64")

describe("registry credentials for pulls", () => {
  it("sends each registry only its own credentials", async () => {
    await login({
      "https://index.docker.io/v1/": { auth: basic("hub-user", "hub-secret") },
      "ghcr.io": { auth: basic("gh-user", "gh-secret") },
    })

    await pull("nginx:1.27", "ghcr.io/kiln-site/relay:latest", "quay.io/a/b:1")

    expect(fakeDocker.pulls.get("docker.io/library/nginx:1.27")).toEqual({
      password: "hub-secret",
      serveraddress: "https://index.docker.io/v1/",
      username: "hub-user",
    })
    expect(fakeDocker.pulls.get("ghcr.io/kiln-site/relay:latest")).toEqual({
      password: "gh-secret",
      serveraddress: "ghcr.io",
      username: "gh-user",
    })
    expect(fakeDocker.pulls.get("quay.io/a/b:1")).toBeNull()
  })

  it("finds the Relay's own under another name for Docker Hub", async () => {
    await login({
      "registry-1.docker.io": { auth: basic("hub-user", "hub-secret") },
    })

    await pull("registry-1.docker.io/acme/site:1")

    expect(
      fakeDocker.pulls.get("registry-1.docker.io/acme/site:1")
    ).toMatchObject({ username: "hub-user" })
  })

  it("sends a login given with the pull to its own registry alone, in place of the Relay's", async () => {
    await login({
      "ghcr.io": { auth: basic("relay-user", "relay-secret") },
      "quay.io": { auth: basic("quay-user", "quay-secret") },
    })
    const engine = new DockerEngine(await fakeDocker.listen())
    const logins = [
      { password: "app:secret", registry: "ghcr.io", username: "app-user" },
    ]
    for (const image of [
      "ghcr.io/a/b:1",
      "quay.io/a/b:1",
      "ghcr.io.evil.test/a:1",
    ])
      await Effect.runPromise(engine.pullImage(image, { logins }))

    expect(fakeDocker.pulls.get("ghcr.io/a/b:1")).toEqual({
      password: "app:secret",
      serveraddress: "ghcr.io",
      username: "app-user",
    })
    expect(fakeDocker.pulls.get("quay.io/a/b:1")).toMatchObject({
      username: "quay-user",
    })
    expect(fakeDocker.pulls.get("ghcr.io.evil.test/a:1")).toBeNull()
  })
})
