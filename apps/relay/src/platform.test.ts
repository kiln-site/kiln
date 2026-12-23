import { createHmac } from "node:crypto"
import { hostname } from "node:os"

import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import { DockerEngine } from "./docker-engine.js"
import {
  addOwnerInvitation,
  isPlatformOwner,
  identifyHearth,
  mayReadRecoveryCode,
  reconcilePlatform,
  runPlatformCli,
  startPlatform,
} from "./platform.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness, TEST_NAMESPACE } from "./test/relay.js"

const names = {
  database: `${TEST_NAMESPACE}-kiln-hearth-mysql`,
  hearth: `${TEST_NAMESPACE}-kiln-hearth`,
  volume: `${TEST_NAMESPACE}-kiln-hearth-mysql`,
}

function run<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(effect)
}

// A Relay started with KILN_RELAY_MODE=platform, in its own container.
async function platformRelay() {
  // Tests don't run in the Relay's container, so they name it.
  const { config } = await relayHarness({
    KILN_RELAY_CONTAINER: hostname(),
    KILN_RELAY_MODE: "platform",
  })
  fakeDocker.addContainer({
    image: "ghcr.io/kiln-site/relay:latest-nightly",
    name: hostname(),
    running: true,
  })
  const engine = new DockerEngine(config.dockerSocket)
  const { state } = await run(
    startPlatform(config, engine, {
      environment: { KILN_URL: "https://kiln.example.test" },
      pairedClients: 0,
      saveInputs: true,
    })
  )
  const context = { attachRelay: true, config, engine }
  return {
    config,
    pass: () => run(reconcilePlatform(context)),
    recover: (confirm: string) =>
      run(
        runPlatformCli(
          ["platform", "recover", "--confirm", confirm],
          context,
          () => undefined
        )
      ),
    state,
  }
}

describe("platform mode", () => {
  it("never starts an empty database in place of one whose volume was lost", async () => {
    const relay = await platformRelay()
    await relay.pass()
    fakeDocker.removeContainer(names.database)
    fakeDocker.volumes.delete(names.volume)

    const result = await relay.pass()

    expect(result.blocked).toBe(true)
    expect(fakeDocker.volumes.has(names.volume)).toBe(false)
    expect(fakeDocker.container(names.database)).toBeUndefined()

    // An operator confirms: the database starts empty and Hearth waits,
    // stopped, for a platform backup to be restored into it.
    await expect(relay.recover("wrong")).rejects.toThrow("--confirm")
    await relay.recover(relay.state?.installationId ?? "")
    await relay.pass()
    expect(fakeDocker.container(names.database)?.state.running).toBe(true)
    expect(fakeDocker.container(names.hearth)?.state.running).toBe(false)
  })

  it("lets only the Hearth it installed manage Kiln's services", async () => {
    const { config, state } = await platformRelay()
    const owner = { invitationId: "bootstrap", role: "full_access" as const }
    const withOwner = await run(
      addOwnerInvitation(config.dataDirectory, "bootstrap")
    )

    expect(isPlatformOwner(state, owner)).toBe(false)
    expect(isPlatformOwner(withOwner, owner)).toBe(true)
    expect(isPlatformOwner(withOwner, { ...owner, role: "read_only" })).toBe(
      false
    )
    expect(
      isPlatformOwner(withOwner, { ...owner, invitationId: "another-pairing" })
    ).toBe(false)
  })
})

// As Coolify deploys it: nothing but the secret in its environment says
// which container is Hearth.
it("gives Kiln's recovery code only to a Hearth that proves it runs here", async () => {
  const { config, state } = await relayHarness({
    KILN_INSTALLATION_ID: "coolify",
  })
  const secret = "1:hearth-secret"
  const hearth = fakeDocker.addContainer({
    env: { BETTER_AUTH_SECRETS: secret },
    image: "ghcr.io/kiln-site/hearth:latest",
    name: "y7m44jcsfszy-074805",
    running: true,
  })
  const other = fakeDocker.addContainer({ name: "another", running: true })
  const engine = new DockerEngine(config.dockerSocket)
  const identify = (
    clientId: string,
    containerId: string,
    key: string,
    installationId = "coolify"
  ) =>
    run(
      identifyHearth(engine, config, state, {
        clientId,
        containerId,
        installationId,
        proof: createHmac("sha256", key)
          .update("transcript")
          .digest("base64url"),
        transcript: "transcript",
      })
    )
  const may = (id: string, role: "full_access" | "read_only" = "full_access") =>
    mayReadRecoveryCode(config, null, { id, invitationId: "any", role })

  // Without the container's secret, naming a container without one, or
  // proven, but of another installation.
  expect(await identify("friend", hearth.id, "1:guessed")).toBe(false)
  expect(await identify("friend", other.id, secret)).toBe(false)
  expect(await identify("friend", hearth.id, secret, "another")).toBe(false)
  expect(may("friend")).toBe(false)

  expect(await identify("hearth", hearth.id, secret)).toBe(true)
  expect(may("hearth")).toBe(true)
  expect(may("hearth", "read_only")).toBe(false)
  expect(may("friend")).toBe(false)
})
