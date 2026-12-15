import { describe, expect, it } from "vite-plus/test"

import { brickRecipeSchema } from "./brick-recipe"
import {
  connectedGroupApp,
  groupBrickInstall,
  resolveGroupApps,
  groupConnectionEnvironment,
} from "./group-bricks"

const web = {
  kind: "app",
  deploy: { type: "image", image: "ghcr.io/acme/analytics:{{ tag }}" },
  connect: {
    database: {
      DATABASE_URL: "{{ connection }}",
      DATABASE_HOST: "{{ host }}:{{ port }}",
      REGION: "{{ region }}",
    },
  },
}

describe("a group Brick", () => {
  it("gives an App what reaching each database takes, and the group's answers", () => {
    const connection = {
      connection: "postgresql://kiln:secret@database-1:5432/kiln",
      host: "database-1",
      name: "kiln",
      password: "secret",
      port: "5432",
      username: "kiln",
    }
    expect(
      groupConnectionEnvironment(
        web,
        { database: connection },
        { region: "eu" }
      )
    ).toEqual({
      environment: {
        DATABASE_HOST: "database-1:5432",
        DATABASE_URL: connection.connection,
        REGION: "eu",
      },
    })
    // A database that wasn't made gives nothing to connect with.
    expect(groupConnectionEnvironment(web, {}, {})).toEqual({
      problem: "database wasn't made",
    })
    // One variable can't smuggle in another.
    expect(
      groupConnectionEnvironment(
        web,
        { database: { ...connection, host: "x\nADMIN=1" } },
        { region: "eu" }
      )
    ).toEqual({ problem: "DATABASE_HOST can't hold a line break" })
  })
})

it("binds inherited inputs and connects private members in dependency order without publishing ports", () => {
  const base = {
    format: "kiln.brick/v2",
    metadata: {
      id: "logs",
      name: "Logs",
      author: "Test",
      summary: "Store logs",
    },
  }
  const logs = brickRecipeSchema.parse({
    ...base,
    kind: "app",
    tags: ["logs", "shared"],
    inputs: [{ key: "store", type: "text", label: "Store", destination: "s3" }],
    deploy: {
      type: "compose",
      compose: "services: {}",
      destination: "store",
      ports: [{ name: "api", service: "logs", port: 3100, expose: "private" }],
    },
  })
  const reader = brickRecipeSchema.parse({
    ...base,
    metadata: { ...base.metadata, id: "reader" },
    kind: "app",
    inputs: [{ key: "url", type: "text", label: "Backend URL" }],
    deploy: {
      type: "compose",
      compose: "services: {}",
      env: { URL: "{{ url }}", HOST: "{{ storage.host }}" },
    },
  })
  const group = brickRecipeSchema.parse({
    ...base,
    kind: "group",
    group: {
      members: {
        query: {
          kind: "app",
          brick: "reader",
          connect: { storage: { URL: "{{ connection }}" } },
        },
        storage: {
          kind: "app",
          brick: "logs",
          alias: "log-store",
          tags: ["shared", "archive"],
        },
      },
    },
  })
  expect(() => resolveGroupApps(group, [])).toThrow()
  const expanded = brickRecipeSchema.parse(
    resolveGroupApps(group, [logs, reader])
  )
  expect(
    groupBrickInstall(expanded, { store: "gateway:abcdef123456:../backups" })
  ).toHaveProperty("problem")
  const result = groupBrickInstall(expanded, {
    store: "gateway:abcdef123456",
  })
  if ("problem" in result) throw new Error(result.problem)
  const [storage, query] = result.install.apps
  expect(storage?.destination).toEqual({
    id: "abcdef123456",
    kind: "s3",
    allocationId: null,
    readOnly: false,
  })
  expect(expanded.group?.members.storage?.tags).toEqual([
    "logs",
    "shared",
    "archive",
  ])
  expect(expanded.group?.members.storage?.alias).toBe("log-store")
  expect(storage?.ports).toBeUndefined()
  expect(storage?.web).toBeUndefined()
  const bound = connectedGroupApp(
    query!,
    result.install.apps,
    new Map([["storage", "aaaaaaaaaaaa"]]),
    {},
    result.install.answers
  )
  expect(bound).toMatchObject({
    environment: {
      URL: "http://logs.app-aaaaaaaaaaaa:3100",
      HOST: "logs.app-aaaaaaaaaaaa",
    },
    peers: ["aaaaaaaaaaaa"],
    runs: { content: "services: {}" },
  })
})
