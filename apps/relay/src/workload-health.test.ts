import { Effect } from "effect"
import { describe, expect, it } from "vite-plus/test"

import type { DockerContainerSummary, DockerEngine } from "./docker-engine.js"
import { WorkloadHealth } from "./workload-health.js"

const appId = "a".repeat(12)

interface Seen {
  id?: string
  names?: Array<string>
  /** What an inspect of it answers. */
  inspect?: object
  service?: string
  state: string
  status: string
}

function container(seen: Seen): DockerContainerSummary {
  const id = seen.id ?? seen.service ?? "web"
  return {
    Id: id,
    Image: "app:latest",
    Labels: {
      "kiln.app.id": appId,
      "kiln.app.service": seen.service ?? "app",
      "kiln.resource.kind": "app",
    },
    Names: seen.names ?? [`/${id}`],
    State: seen.state,
    Status: seen.status,
  } as unknown as DockerContainerSummary
}

// Looks twice, since what Docker is asked about the first arrives for the next.
async function healthOf(seen: ReadonlyArray<Seen>, deploying = false) {
  return healthAfter([seen], deploying)
}

// The same, of containers that were each of these in turn.
async function healthAfter(
  turns: ReadonlyArray<ReadonlyArray<Seen>>,
  deploying = false
) {
  const inspected = new Map<string, object>()
  const engine = {
    inspectContainer: (id: string) => Effect.succeed(inspected.get(id)),
  } as unknown as Pick<DockerEngine, "inspectContainer">
  const health = new WorkloadHealth(
    { resourceNamespace: "" },
    engine,
    () => deploying
  )
  for (const seen of turns) {
    for (const one of seen)
      inspected.set(container(one).Id, one.inspect ?? { State: {} })
    health.observe(seen.map(container))
    await new Promise((resolve) => setImmediate(resolve))
    health.observe(seen.map(container))
  }
  return health.current()?.[0]
}

describe("an App's health", () => {
  it("is what its health check says, and why it fails", async () => {
    expect(
      await healthOf([{ state: "running", status: "Up 9 seconds (healthy)" }])
    ).toMatchObject({ id: appId, state: "healthy", type: "app" })
    expect(
      await healthOf([
        {
          inspect: {
            State: {
              Health: {
                Log: [
                  {
                    ExitCode: 22,
                    Output:
                      "curl: (22) The requested URL returned error: 503 token=secret",
                  },
                ],
                Status: "unhealthy",
              },
            },
          },
          state: "running",
          status: "Up 5 minutes (unhealthy)",
        },
      ])
    ).toMatchObject({
      reason: "Its health check fails: HTTP 503",
      state: "unhealthy",
    })
  })

  it("isn't settled in a container's first minute", async () => {
    expect(
      await healthOf([{ state: "running", status: "Up 12 seconds" }])
    ).toMatchObject({ state: "starting" })
    expect(
      await healthOf([{ state: "running", status: "Up About a minute" }])
    ).toMatchObject({ state: "healthy" })
  })

  it("tells a crash from a stop, whatever the process exited with", async () => {
    const exited = { state: "exited", status: "Exited (1) 3 minutes ago" }
    const restart = (Name: string) => ({
      HostConfig: { RestartPolicy: { Name } },
      State: { Error: "" },
    })
    // Docker would have brought it back had nobody stopped it.
    expect(
      await healthOf([{ ...exited, inspect: restart("unless-stopped") }])
    ).toMatchObject({ state: "stopped" })
    expect(
      await healthOf([{ ...exited, inspect: restart("no") }])
    ).toMatchObject({ reason: "It exited with code 1", state: "down" })
    expect(
      await healthOf([
        { state: "restarting", status: "Restarting (1) 4 seconds ago" },
      ])
    ).toMatchObject({ state: "down" })
  })

  it("tells running out of memory from a kill, which exit alike", async () => {
    const killed = (OOMKilled: boolean) => ({
      inspect: {
        HostConfig: { RestartPolicy: { Name: "no" } },
        State: { Error: "", OOMKilled },
      },
      state: "exited",
      status: "Exited (137) 3 minutes ago",
    })
    expect(await healthOf([killed(false)])).toMatchObject({ state: "stopped" })
    const ranOut = { reason: "It ran out of memory", state: "down" }
    expect(await healthOf([killed(true)])).toMatchObject(ranOut)
    // What Docker said of it while it only failed its check is out of date.
    const failing = { state: "running", status: "Up 2 minutes (unhealthy)" }
    expect(await healthAfter([[failing], [killed(true)]])).toMatchObject(ranOut)
  })

  it("is as bad as its worst service, which it names", async () => {
    expect(
      await healthOf([
        { service: "web", state: "running", status: "Up 2 hours (healthy)" },
        { service: "jobs", state: "running", status: "Up 2 hours (unhealthy)" },
        { service: "migrate", state: "exited", status: "Exited (0) 2 hours" },
      ])
    ).toMatchObject({ service: "jobs", state: "unhealthy" })
  })

  it("is nobody's to judge while it deploys", async () => {
    expect(
      await healthOf(
        [{ state: "restarting", status: "Restarting (1) 1 second ago" }],
        true
      )
    ).toMatchObject({ state: "starting" })
  })
})
