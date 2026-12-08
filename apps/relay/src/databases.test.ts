import { createHash } from "node:crypto"
import { readdir, readFile, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  relayCreateDatabaseSchema,
  type DatabaseEngine,
} from "@workspace/contracts"

import { Effect } from "effect"
import { describe, expect, it, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { fakeDocker } from "./test/docker.js"
import { databaseBrick } from "./test/database-bricks.js"
import {
  relayHarness,
  TEST_NAMESPACE,
  type RelayHarness,
} from "./test/relay.js"
import { DockerEngine } from "./docker-engine.js"

const password = "correct-horse-battery-staple-1"
const nextPassword = "correct-horse-battery-staple-2"

function createDatabase(
  harness: RelayHarness,
  id: string,
  engine: DatabaseEngine = "postgres"
) {
  return harness.databases.create(
    relayCreateDatabaseSchema.parse({
      databaseName: "kiln_app",
      ...databaseBrick(engine),
      id,
      name: "Main database",
      password,
      username: "kiln_user",
    })
  )
}

function databaseContainer(id: string) {
  const container = fakeDocker.container(
    `${TEST_NAMESPACE}-kiln-db-${id}-database`
  )
  if (!container) throw new Error(`Database ${id} has no container`)
  return container
}

const networkOf = (id: string) => `${TEST_NAMESPACE}-kiln-db-${id}-network`
const volumeOf = (id: string) => `${TEST_NAMESPACE}-kiln-db-${id}-data`

describe("managed database recovery metadata", () => {
  it("labels databases for recovery without putting credentials in labels", async () => {
    const harness = await relayHarness()
    const id = "d".repeat(12)

    await createDatabase(harness, id)

    const container = databaseContainer(id)
    expect(container.labels).toMatchObject({
      "kiln.brick.id": "postgres",
      "kiln.brick.kind": "database",
      "kiln.brick.type": "postgres",
      "kiln.brick.variables": JSON.stringify({ version: "17" }),
      "kiln.database.engine": "postgres",
      "kiln.database.image": "postgres:17",
      "kiln.database.id": id,
      "kiln.database.network": networkOf(id),
      "kiln.database.volume": volumeOf(id),
      "kiln.relay.owner": TEST_NAMESPACE,
      "kiln.resource.kind": "database",
    })
    const labelText = JSON.stringify(container.labels)
    expect(labelText).not.toContain(password)
    expect(labelText).not.toMatch(/password|secret|kiln_user/iu)
    expect(container.env.POSTGRES_PASSWORD).toBe(password)
    // A fresh Relay recovers the database from Docker alone.
    const [recovered] = await (await harness.restart()).databases.list()
    expect(recovered).toMatchObject({
      brickId: "postgres",
      engine: "postgres",
      id,
      observedState: "running",
    })
  })

  it("puts back a database a restart caught set aside", async () => {
    const harness = await relayHarness()
    const id = "d".repeat(12)
    await createDatabase(harness, id)
    const original = databaseContainer(id)
    const engine = new DockerEngine(harness.config.dockerSocket)
    // As a Relay that stopped right after setting the old container aside.
    await Effect.runPromise(
      engine.stopContainer(original.id, {
        seconds: 1,
        timeout: 5_000,
      })
    )
    await Effect.runPromise(
      engine.renameContainer(original.id, `${original.name}-replaced-0000`)
    )
    expect(await harness.databases.list()).toHaveLength(0)

    await harness.databases.recoverReplacements()

    expect(databaseContainer(id)).toMatchObject({ id: original.id })
    expect(databaseContainer(id).state.running).toBe(true)
    expect(await harness.databases.list()).toHaveLength(1)
  })
})

describe("a database made before databases ran Bricks", () => {
  // As a Relay labelled one then: its engine, and nothing of a Brick.
  function asMadeBefore(id: string) {
    const container = databaseContainer(id)
    for (const label of Object.keys(container.labels)) {
      if (
        label.startsWith("kiln.brick.") ||
        [
          "kiln.database.command",
          "kiln.database.data-mount",
          "kiln.database.port",
          "kiln.database.ready",
        ].includes(label)
      ) {
        delete container.labels[label]
      }
    }
    return container
  }

  it.each(["postgres", "redis"] as const)(
    "is read as its engine's Brick, and replaced as it ran (%s)",
    async (engine) => {
      const harness = await relayHarness()
      const id = "f".repeat(12)
      await createDatabase(harness, id, engine)
      const before = asMadeBefore(id)

      const [listed] = await harness.databases.list()
      expect(listed).toMatchObject({
        brickId: engine,
        engine,
        internalPort: engine === "postgres" ? 5432 : 6379,
      })

      await harness.databases.redeploy(id)

      const after = databaseContainer(id)
      expect(after.id).not.toBe(before.id)
      expect(after.cmd).toEqual(before.cmd)
      expect(after.mounts).toEqual(before.mounts)
      expect(after.env).toEqual(before.env)
      expect(after.state.running).toBe(true)
    }
  )
})

describe("managed database redeploy", () => {
  it("replaces the container from its image pulled anew, over the same data and login", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id)
    const before = databaseContainer(id)
    fakeDocker.pulls.clear()

    const database = await harness.databases.redeploy(id)

    const after = databaseContainer(id)
    expect(after.id).not.toBe(before.id)
    // The tag it was made from, pulled again: never another version.
    expect([...fakeDocker.pulls.keys()]).toEqual([
      `docker.io/library/${before.image}`,
    ])
    expect(after.image).toBe(before.image)
    expect(after.mounts).toEqual(before.mounts)
    expect(after.env).toEqual(before.env)
    expect(after.labels).toMatchObject({
      "kiln.database.id": id,
      "kiln.database.volume": volumeOf(id),
    })
    expect(after.state.running).toBe(true)
    expect(database).toMatchObject({ id, observedState: "running" })
  })

  it("installs a newer revision of its Brick over the same data and login", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id, "mariadb")
    const before = databaseContainer(id)
    const { recipe, recipeDefinition } = databaseBrick("mariadb")
    if (recipeDefinition.deploy?.type !== "image") throw new Error("No image")

    const database = await harness.databases.redeploy(
      id,
      undefined,
      undefined,
      {
        recipe,
        recipeDefinition: {
          ...recipeDefinition,
          deploy: {
            ...recipeDefinition.deploy,
            env: { ...recipeDefinition.deploy.env, TZ: "UTC" },
          },
          metadata: { ...recipeDefinition.metadata, revision: 2 },
        },
      }
    )

    const after = databaseContainer(id)
    expect(after.id).not.toBe(before.id)
    expect(after.mounts).toEqual(before.mounts)
    // What the new recipe adds, and the login exactly as the engine was
    // first given it: the root password is not made again.
    expect(after.env).toMatchObject({
      MARIADB_DATABASE: before.env.MARIADB_DATABASE,
      MARIADB_PASSWORD: before.env.MARIADB_PASSWORD,
      MARIADB_ROOT_PASSWORD: before.env.MARIADB_ROOT_PASSWORD,
      MARIADB_USER: before.env.MARIADB_USER,
      TZ: "UTC",
    })
    expect(before.env.MARIADB_ROOT_PASSWORD).toBeTruthy()
    expect(after.labels).toMatchObject({
      "kiln.brick.revision": "2",
      "kiln.database.volume": volumeOf(id),
    })
    expect(database).toMatchObject({
      brickRevision: 2,
      id,
      observedState: "running",
    })
  })

  it("moves a database to a newer version over the same data and login, and never back", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await harness.databases.create(
      relayCreateDatabaseSchema.parse({
        databaseName: "kiln_app",
        ...databaseBrick("mariadb"),
        id,
        name: "Main database",
        password,
        username: "kiln_user",
        variables: { version: "10.11" },
      })
    )
    const before = databaseContainer(id)
    const brick = databaseBrick("mariadb")

    const database = await harness.databases.redeploy(
      id,
      undefined,
      undefined,
      { ...brick, variables: { version: "11.8" } }
    )

    const after = databaseContainer(id)
    expect(after.image).toBe("mariadb:11.8")
    expect(after.mounts).toEqual(before.mounts)
    expect(after.env).toMatchObject({
      MARIADB_PASSWORD: before.env.MARIADB_PASSWORD,
      MARIADB_ROOT_PASSWORD: before.env.MARIADB_ROOT_PASSWORD,
    })
    expect(database.variables).toMatchObject({ version: "11.8" })

    // Back to an older release, or a new secret, is refused as it stands.
    for (const variables of [
      { version: "10.11" },
      { root_password: "chosen-by-someone" },
    ] as Array<Record<string, string>>) {
      await expect(
        harness.databases.redeploy(id, undefined, undefined, {
          ...brick,
          variables,
        })
      ).rejects.toThrow(/can't be installed/u)
      expect(databaseContainer(id).id).toBe(after.id)
      expect(databaseContainer(id).state.running).toBe(true)
    }
  })

  it("keeps a Postgres database on its major version", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id)
    const before = databaseContainer(id)

    await expect(
      harness.databases.redeploy(id, undefined, undefined, {
        ...databaseBrick("postgres"),
        variables: { version: "16" },
      })
    ).rejects.toThrow(/Postgres can't move/u)

    expect(databaseContainer(id).id).toBe(before.id)

    // Any tag the image publishes: a newer release of the same major, and
    // another variant of it.
    for (const version of ["17.9", "17.9-alpine"]) {
      await harness.databases.redeploy(id, undefined, undefined, {
        ...databaseBrick("postgres"),
        variables: { version },
      })
      expect(databaseContainer(id).image).toBe(`postgres:${version}`)
    }
    await expect(
      harness.databases.redeploy(id, undefined, undefined, {
        ...databaseBrick("postgres"),
        variables: { version: "16" },
      })
    ).rejects.toThrow(/Postgres can't move/u)
    await expect(
      harness.databases.redeploy(id, undefined, undefined, {
        ...databaseBrick("postgres"),
        variables: { version: "17.2-alpine" },
      })
    ).rejects.toThrow(/can't go back/u)
  })

  it("leaves a database as it is when a newer revision would leave its data behind", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id)
    const before = databaseContainer(id)
    const { recipe, recipeDefinition } = databaseBrick("postgres")
    if (recipeDefinition.deploy?.type !== "image") throw new Error("No image")

    await expect(
      harness.databases.redeploy(id, undefined, undefined, {
        recipe,
        recipeDefinition: {
          ...recipeDefinition,
          deploy: {
            ...recipeDefinition.deploy,
            volumes: ["/var/lib/postgresql"],
          },
          metadata: { ...recipeDefinition.metadata, revision: 2 },
        },
      })
    ).rejects.toThrow(/keeps its data in/u)

    const after = databaseContainer(id)
    expect(after.id).toBe(before.id)
    expect(after.state.running).toBe(true)
  })

  it("puts the old container back, running, when the new one doesn't start", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id)
    const before = databaseContainer(id)
    fakeDocker.failNext({ command: "start" }, "no space left on device")

    await expect(harness.databases.redeploy(id)).rejects.toThrow(
      "no space left on device"
    )

    expect(databaseContainer(id).id).toBe(before.id)
    expect(databaseContainer(id).state.running).toBe(true)
    expect(await harness.databases.list()).toHaveLength(1)
  })

  it("leaves the database running when its image can't be pulled", async () => {
    const harness = await relayHarness()
    const id = "e".repeat(12)
    await createDatabase(harness, id)
    const before = databaseContainer(id)
    fakeDocker.failNext({ command: "pull" }, "registry unreachable")

    await expect(harness.databases.redeploy(id)).rejects.toThrow(
      "registry unreachable"
    )

    expect(databaseContainer(id)).toBe(before)
    expect(before.state.running).toBe(true)
  })
})

describe("managed database flags", () => {
  function createWithFlags(
    harness: RelayHarness,
    id: string,
    engine: DatabaseEngine,
    flags: Array<string>
  ) {
    return harness.databases.create(
      relayCreateDatabaseSchema.parse({
        databaseName: "kiln_app",
        ...databaseBrick(engine),
        flags,
        id,
        name: "Main database",
        password,
        username: "kiln_user",
      })
    )
  }

  it("starts its server with them, keeps them across deploys, and changes them by one", async () => {
    const harness = await relayHarness()
    const id = "f".repeat(12)
    const flags = [
      "--mysql-native-password=ON",
      "--sql-mode=NO_ENGINE_SUBSTITUTION",
    ]
    await createWithFlags(harness, id, "mysql", flags)
    // The image's entrypoint runs mysqld with arguments that start with a
    // dash.
    expect(databaseContainer(id).cmd).toEqual(flags)

    // Deployed again as it is, and from a fresh Relay, it keeps them.
    await harness.databases.redeploy(id)
    expect(databaseContainer(id).cmd).toEqual(flags)
    const [recovered] = await (await harness.restart()).databases.list()
    expect(recovered?.flags).toEqual(flags)

    const changed = ["--character-set-server=utf8mb4"]
    const database = await harness.databases.redeploy(
      id,
      undefined,
      undefined,
      undefined,
      changed
    )
    expect(database.flags).toEqual(changed)
    expect(databaseContainer(id).cmd).toEqual(changed)

    await harness.databases.redeploy(id, undefined, undefined, undefined, [])
    expect(databaseContainer(id).cmd).toEqual([])
    expect(databaseContainer(id).labels).not.toHaveProperty(
      "kiln.database.flags"
    )
    expect((await harness.databases.list())[0]?.flags).toEqual([])
  })

  it("adds them after its Brick's own command", async () => {
    const harness = await relayHarness()
    const id = "f".repeat(12)
    await createWithFlags(harness, id, "redis", ["--maxmemory", "100mb"])

    const cmd = databaseContainer(id).cmd
    expect(cmd[0]).toBe("redis-server")
    expect(cmd).toContain("--aclfile")
    expect(cmd.slice(-2)).toEqual(["--maxmemory", "100mb"])
  })

  it("keeps the flags it had, and says why, when its server won't start with new ones", async () => {
    const harness = await relayHarness()
    const id = "f".repeat(12)
    // Its server, which runs until it's told a flag it doesn't know.
    fakeDocker.entrypoints.set("", (container) => {
      if (!container.cmd.includes("--no-such-option")) {
        return new Promise(() => {})
      }
      container.logs.push({
        text: "[ERROR] [Server] unknown variable 'no-such-option'.",
        time: new Date().toISOString(),
      })
      return Promise.resolve({ exitCode: 1 })
    })
    await createWithFlags(harness, id, "mariadb", ["--max-connections=200"])
    const before = databaseContainer(id)

    await expect(
      harness.databases.redeploy(id, undefined, undefined, undefined, [
        "--no-such-option",
      ])
    ).rejects.toThrow("unknown variable 'no-such-option'")

    expect(databaseContainer(id).id).toBe(before.id)
    expect(databaseContainer(id).state.running).toBe(true)
    expect((await harness.databases.list())[0]?.flags).toEqual([
      "--max-connections=200",
    ])
  })
})

describe("managed database power state", () => {
  it("shows a database someone killed as stopped, and one that crashed as failed", async () => {
    const harness = await relayHarness()
    const id = "c".repeat(12)
    await createDatabase(harness, id)
    const observed = async () =>
      (await harness.databases.list())[0]?.observedState

    await harness.power.requested("database", id, "kill")
    expect(await observed()).toBe("stopped")

    await harness.power.requested("database", id, "start")
    const { name } = databaseContainer(id)
    fakeDocker.exit(name, { exitCode: 137, oomKilled: true })
    expect(await observed()).toBe("failed")
    await harness.power.requested("database", id, "start")
    fakeDocker.exit(name, { exitCode: 1 })
    expect(await observed()).toBe("failed")
  })
})

describe("managed database credentials and dumps", () => {
  const credentials = { password, username: "kiln_user" }

  it.each([["redis", "REDISCLI_AUTH"]] as const)(
    "rotates %s credentials without exposing passwords to process arguments",
    async (engine, environmentName) => {
      const harness = await relayHarness()
      const id = "e".repeat(12)
      await createDatabase(harness, id, engine)

      await harness.databases.rotateCredentials({
        currentPassword: password,
        databaseId: id,
        nextPassword,
        username: "kiln_user",
      })

      const acl = fakeDocker.volumes.get(volumeOf(id))?.files.get("users.acl")
      expect(acl).toContain(
        createHash("sha256").update(nextPassword).digest("hex")
      )
      expect(acl).not.toContain(nextPassword)
      const client = databaseContainer(id).processes.at(-1)
      expect(client?.env).toEqual({ [environmentName]: password })
      expect(client?.argv.join(" ")).not.toContain(password)
    }
  )

  it.each([
    ["mysql", "MYSQL_PWD"],
    ["postgres", "PGPASSWORD"],
  ] as const)(
    "rotates a %s password without exposing it to process arguments",
    async (engine, environmentName) => {
      const harness = await relayHarness()
      const id = "e".repeat(12)
      await createDatabase(harness, id, engine)

      await harness.databases.rotateCredentials({
        currentPassword: password,
        databaseId: id,
        nextPassword,
        username: "kiln_user",
      })

      const client = databaseContainer(id).processes.at(-1)
      expect(client?.env).toEqual({ [environmentName]: password })
      expect(client?.argv.join(" ")).not.toContain(password)
    }
  )

  it("exports a dump far past the old limit for download, keeping the last whole one when a dump fails", async () => {
    const harness = await relayHarness()
    const id = "7".repeat(12)
    await createDatabase(harness, id)
    const container = databaseContainer(id)
    container.sqlDump = "-- PostgreSQL database dump\n".repeat(50_000)

    const exported = await harness.databases.exportDump({
      ...credentials,
      databaseId: id,
    })
    const file = join(harness.databases.dumpDirectory, id, exported.path)
    expect(await readFile(file, "utf8")).toBe(container.sqlDump)
    // A dump holds all of the database's data, for the Relay alone to read.
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(dirname(file))).mode & 0o777).toBe(0o700)

    const whole = container.sqlDump
    container.sqlDump = "-- partial"
    fakeDocker.programFailures.set("pg_dump", "pg_dump: error: query failed")
    await expect(
      harness.databases.exportDump({ ...credentials, databaseId: id })
    ).rejects.toThrow("pg_dump: error: query failed")
    expect(await readFile(file, "utf8")).toBe(whole)
    expect(await readdir(join(harness.databases.dumpDirectory, id))).toEqual([
      exported.path,
    ])
  })
})
