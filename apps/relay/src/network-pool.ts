import { randomInt } from "node:crypto"
import { readFile } from "node:fs/promises"
import { endianness } from "node:os"
import { join } from "node:path"

import { PRIVATE_NETWORK_RANGE, privateNetworkPool } from "@workspace/contracts"
import { Effect } from "effect"

import type { RelayConfig } from "./config.js"
import { DockerEngineError, type DockerEngine } from "./docker-engine.js"

type PoolConfig = Pick<
  RelayConfig,
  "networkPool" | "hostRootDirectory" | "hostAccess"
>

// One slot per /24. Reserve every slot touched, even by a single-host
// route, and count overlapping Docker networks and host routes only once.
const freeNetworks = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: PoolConfig,
  range: string
) {
  const pool = privateNetworkPool(range)
  if (!pool || !config.hostAccess) return null
  // PID 1 in the host mount sees the host network namespace. /proc/net
  // (even through the mount) would instead describe this container.
  const routes = yield* Effect.tryPromise(() =>
    readFile(join(config.hostRootDirectory, "proc/1/net/route"), "utf8")
  ).pipe(Effect.orElseSucceed(() => null))
  if (!routes) return null

  const used = new Uint8Array(pool.size)
  const exclude = (address: number, addresses: number) => {
    const first = Math.floor(address / 256) - pool.start
    const end = Math.ceil((address + addresses) / 256) - pool.start
    if (end > 0 && first < pool.size) used.fill(1, Math.max(0, first), end)
  }
  const [header, ...rows] = routes.trim().split("\n")
  if (!header?.includes("Destination") || !rows.length) return null
  for (const row of rows) {
    const fields = row.trim().split(/\s+/u)
    const address = routeNumber(fields[1])
    const mask = routeNumber(fields[7])
    if (address === null || mask === null) return null
    if (mask !== 0) exclude(address, 2 ** 32 - mask)
  }
  // Internal networks and networks with no running containers may have
  // no host route. Include other Docker users' allocations too.
  for (const network of yield* engine.listNetworks()) {
    for (const { Subnet } of network.IPAM?.Config ?? []) {
      if (!Subnet || Subnet.includes(":")) continue
      const [ip, prefix] = Subnet.split("/")
      const address = ip!
        .split(".")
        .reduce((n, octet) => n * 256 + Number(octet), 0)
      exclude(address, 2 ** (32 - Number(prefix)))
    }
  }
  const free: number[] = []
  for (let i = 0; i < used.length; i++) {
    if (!used[i]) free.push(pool.start + i)
  }
  return { range, free, total: pool.size }
})

function routeNumber(hex: string | undefined) {
  if (!hex || !/^[0-9a-f]{8}$/iu.test(hex)) return null
  const bytes = Buffer.from(hex, "hex")
  return endianness() === "LE" ? bytes.readUInt32LE() : bytes.readUInt32BE()
}

// /info only reports pools the operator configured. Even a prefix-only
// request would override their size. A CIDR in Kiln is an explicit override.
const allocation = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: PoolConfig
) {
  const setting = config.networkPool
  if (setting === "docker") return { mode: "docker" } as const
  const info = yield* engine.info()
  const custom = info.DefaultAddressPools?.some(
    ({ Base }) => !Base.includes(":")
  )
  const auto = setting === "auto"
  if (auto && custom) return { mode: "custom" } as const
  const pool = yield* freeNetworks(
    engine,
    config,
    auto ? PRIVATE_NETWORK_RANGE : setting
  )
  // Engine 29 can choose a /24 from its built-in pools when the host
  // routes are unreadable or the entire automatic range is taken.
  const subnet =
    !custom && Number(info.ServerVersion?.split(".")[0]) >= 29
      ? "0.0.0.0/24"
      : undefined
  if (!pool) return { mode: "unavailable", subnet } as const
  return { mode: "kiln", pool, auto, subnet } as const
})

export const networkCapacity = Effect.fnUntraced(function* (
  engine: DockerEngine,
  config: PoolConfig
) {
  const plan = yield* allocation(engine, config)
  if (plan.mode !== "kiln") return plan.mode
  const { pool } = plan
  if (plan.auto && !pool.free.length) return "full" as const
  return { range: pool.range, available: pool.free.length, total: pool.total }
})

export const createPrivateNetwork = Effect.fn("Relay.createPrivateNetwork")(
  function* (
    engine: DockerEngine,
    config: PoolConfig,
    options: Omit<Parameters<DockerEngine["createNetwork"]>[0], "subnet">
  ) {
    const plan = yield* allocation(engine, config)
    if (plan.mode !== "kiln") {
      return yield* engine.createNetwork(
        plan.mode === "unavailable"
          ? { ...options, subnet: plan.subnet }
          : options
      )
    }
    const { pool } = plan
    // Docker owns the reservation. Another deployment (or another Docker
    // client) can take a slot between list and create. Retry only overlaps.
    const start = pool.free.length ? randomInt(pool.free.length) : 0
    for (let i = 0; i < pool.free.length; i++) {
      const slot = pool.free[(start + i) % pool.free.length]!
      const subnet = `${Math.floor(slot / 65536)}.${Math.floor(slot / 256) % 256}.${slot % 256}.0/24`
      const created = yield* engine.createNetwork({ ...options, subnet }).pipe(
        Effect.catchIf(
          (error) => /pool overlaps/i.test(error.reason),
          () => Effect.succeed(null)
        )
      )
      if (created) {
        const remaining = pool.free.length - i - 1
        if (remaining <= pool.total / 10) {
          yield* Effect.logWarning("Private network capacity is low", {
            range: pool.range,
            remaining,
            total: pool.total,
          })
        }
        return created
      }
    }
    if (plan.auto) {
      yield* Effect.logWarning(
        "No space in Kiln’s default network range. Using Docker’s pools",
        { range: pool.range }
      )
      return yield* engine.createNetwork({ ...options, subnet: plan.subnet })
    }
    return yield* new DockerEngineError({
      operation: "POST /networks/create",
      reason: `No free /24 networks in ${pool.range}. Expand KILN_RELAY_NETWORK_POOL in Kiln → Info → Settings or set it to docker.`,
    })
  }
)
