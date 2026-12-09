import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

import { NO_RESOURCE_LIMITS } from "@workspace/contracts"

import type { DockerEngine } from "./docker-engine.js"
import { OperationLanes } from "./operation-lanes.js"
import { ResourceAllocations } from "./resource-limits.js"
import { WorkloadSlice } from "./workload-slice.js"

const MEBIBYTE = 1024 ** 2

// The slice as the host holds it, driven by what the scripts ask for.
class Host {
  readonly enabled = true
  limitBytes: number | null = null
  populated = false
  /** What the kernel reports, when it isn't what systemd was told. */
  kernelBytes: number | null = null

  runOnce(script: string) {
    return Effect.sync(() => {
      if (script.includes("MemoryMax=infinity")) {
        this.limitBytes = null
        return ""
      }
      const applied = /MemoryMax=(\d+)/u.exec(script)
      if (applied) {
        this.limitBytes = Number(applied[1])
        return ""
      }
      if (script.includes("memory.max")) {
        const wanted = /= "(\d+)" \]/u.exec(script)?.[1]
        return String(this.kernelBytes ?? this.limitBytes) === wanted
          ? "enforced\n"
          : ""
      }
      const limit = this.limitBytes ?? "infinity"
      return `${limit} ${this.populated ? 1 : 0}\n`
    })
  }
}

// Docker, as far as the probe sees it.
class Engine {
  readonly containers = new Set<string>()
  placedWorkloads: ReadonlyArray<{ readonly Id: string }> = []

  listContainers = () => Effect.succeed(this.placedWorkloads)

  createContainer = (name: string) =>
    Effect.sync(() => {
      this.containers.add(name)
      return { Id: name }
    })

  info = () =>
    Effect.succeed({
      CgroupDriver: "systemd",
      CgroupVersion: "2",
      SecurityOptions: [],
    })

  removeContainer = (name: string) =>
    Effect.sync(() => void this.containers.delete(name))

  startContainer = () => Effect.void
}

function setup(options: { readonly workloadMemoryLimit?: boolean } = {}) {
  const host = new Host()
  const engine = new Engine()
  const allocations = new ResourceAllocations({
    mode: "node",
    reservedMemoryBytes: 1024 ** 3,
  })
  allocations.register("server", async () => [
    {
      id: "other",
      limits: { ...NO_RESOURCE_LIMITS, memoryBytes: 0 },
      running: true,
    },
  ])
  const slice = new WorkloadSlice(
    {
      resourceNamespace: "",
      workloadMemoryLimit: options.workloadMemoryLimit ?? true,
    },
    engine as unknown as DockerEngine,
    host,
    allocations,
    new OperationLanes()
  )
  const wanted =
    Math.floor(allocations.assignableMemoryBytes / MEBIBYTE) * MEBIBYTE
  return { allocations, engine, host, slice, wanted }
}

describe("the workload slice", () => {
  it.effect("places workloads once the kernel enforces the limit", () =>
    Effect.gen(function* () {
      const { allocations, host, slice, wanted } = setup()
      assert.isUndefined(allocations.workloadSpec().cgroupParent)
      yield* slice.reconcile()
      assert.strictEqual(host.limitBytes, wanted)
      assert.strictEqual(allocations.workloadLimit.limitBytes, wanted)
      assert.isDefined(allocations.workloadSpec().cgroupParent)
    })
  )

  it.effect("never lowers a limit, even on an empty slice", () =>
    Effect.gen(function* () {
      const { allocations, host, slice, wanted } = setup()
      const higher = wanted + 64 * MEBIBYTE
      host.limitBytes = higher
      yield* slice.reconcile()
      assert.strictEqual(host.limitBytes, higher)
      assert.strictEqual(allocations.workloadLimit.limitBytes, higher)
    })
  )

  it.effect("sets no tight first limit where workloads were left placed", () =>
    Effect.gen(function* () {
      const { engine, host, slice, wanted } = setup()
      engine.placedWorkloads = [{ Id: "stopped" }]
      yield* slice.reconcile()
      assert.isAbove(host.limitBytes!, wanted)
    })
  )
})
