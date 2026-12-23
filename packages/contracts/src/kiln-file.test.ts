import { assert, describe, it } from "vite-plus/test"

import { readKilnFile, type KilnFile } from "./kiln-file"

// A Kiln file is written in people's repositories and read from them
// untrusted, so what it means has to hold from one release to the next.

const format = "kiln.file/v1"
const build = { type: "dockerfile", path: "Dockerfile" }

function read(parts: Record<string, unknown> = {}): KilnFile {
  const result = readKilnFile({ format, build, ...parts })
  if ("problem" in result) throw new Error(result.problem)
  return result.file
}

const problem = (parts: Record<string, unknown>) => {
  const result = readKilnFile({ format, build, ...parts })
  return "problem" in result ? result.problem : null
}

describe("readKilnFile", () => {
  it("keeps instance tags separate and rejects invalid names in either list", () => {
    const file = read({
      tags: [" Production "],
      databases: { main: { brick: "mysql", tags: ["nightly"] } },
    })
    assert.deepEqual(file.tags, ["Production"])
    assert.deepEqual(file.databases.main?.tags, ["nightly"])
    for (const tags of [
      "production",
      [""],
      ["{{ main.password }}"],
      ["a".repeat(49)],
    ]) {
      assert.isNotNull(problem({ tags }))
      assert.isNotNull(
        problem({ databases: { main: { brick: "mysql", tags } } })
      )
    }
  })
  it("keeps local database names stable across instance alias overrides", () => {
    const file = read({
      alias: "stats",
      databases: { main: { brick: "mysql", alias: "pinewood-db" } },
      environment:
        "SCHEMA={{ main.database }}\nURL={{ main.url }}\nPROXY={{ velocity.host }}\nID={{ self.id }}",
    })
    assert.equal(file.alias, "stats")
    assert.equal(file.databases.main?.alias, "pinewood-db")
    assert.deepEqual(file.connect.main, {
      SCHEMA: "{{ name }}",
      URL: "{{ connection }}",
    })
    assert.deepEqual(file.environment, {
      PROXY: "{{ velocity.host }}",
      ID: "{{ self.id }}",
    })
    for (const alias of [
      "self",
      "kiln",
      "env",
      "var",
      "git",
      "account",
      "group",
      "relay",
    ])
      assert.isNotNull(problem({ alias }))
    assert.isNotNull(
      problem({ environment: { HOST: "{{ database.main.host }}" } })
    )
  })
  it("distinguishes the App’s web route from a source named domain", () => {
    const file = read({
      alias: "domain",
      environment: {
        HOST: "{{ self.domain }}",
        SITE_URL: "{{ self.url }}",
        OTHER: "{{ domain.url }}",
      },
    })
    assert.equal(file.alias, "domain")
    assert.equal(file.environment.OTHER, "{{ domain.url }}")
    assert.isNotNull(problem({ environment: { HOST: "{{ domain.primary }}" } }))
  })
  it("reads each setting as saving it by hand keeps it", () => {
    const file = read({
      $schema: "https://kiln.site/schema/kiln-file.json",
      command: "npm start",
      environment: { LEVEL: "info", WORKERS: 4, DEBUG: false },
      healthcheck: { command: "wget -qO- localhost:8080" },
      limits: { memory: "512M", cpu: 1.5 },
      mounts: [
        { path: "/app/uploads", volume: "photos" },
        { path: "/etc/app.json", file: "./deploy/app.json" },
        { path: "/etc/flags", content: "beta=true\n", readOnly: false },
        { path: "/var/run/docker.sock", host: "/var/run/docker.sock" },
      ],
      ports: [{ containerPort: 8080, hostPort: 80 }],
      routes: [
        {
          hostname: "acme.com",
          targetPort: 8080,
          www: "redirect",
          proxied: true,
          primary: true,
        },
        { hostname: "api.acme.com", targetPort: 8080 },
      ],
    })
    assert.deepEqual(file, {
      build: { path: "Dockerfile", type: "dockerfile" },
      command: "npm start",
      connect: {},
      databases: {},
      environment: { DEBUG: "false", LEVEL: "info", WORKERS: "4" },
      healthcheck: { command: "wget -qO- localhost:8080" },
      limits: { "": { cpuMillis: 1500, memoryBytes: 512 * 1024 ** 2 } },
      // A file is read-only unless it says otherwise, and nothing else is.
      mounts: [
        {
          path: "/app/uploads",
          readOnly: false,
          service: null,
          volume: "photos",
        },
        {
          file: "deploy/app.json",
          path: "/etc/app.json",
          readOnly: true,
          service: null,
        },
        {
          content: "beta=true\n",
          path: "/etc/flags",
          readOnly: false,
          service: null,
        },
        {
          host: "/var/run/docker.sock",
          path: "/var/run/docker.sock",
          readOnly: false,
          service: null,
        },
      ],
      ports: [{ containerPort: 8080, hostPort: 80, protocol: "tcp" }],
      // As the Add Route dialog would save it: its fields and defaults.
      routes: [
        {
          hostname: "acme.com",
          compress: true,
          httpsRedirect: true,
          name: "",
          path: null,
          redirect: null,
          service: "app",
          stripPrefix: true,
          targetPort: 8080,
          www: "redirect",
          // What Hearth keeps beside the route: the dialog's Cloudflare
          // switch, and the Network page's star.
          primary: true,
          proxied: true,
        },
        // Both are off unless the file says.
        {
          hostname: "api.acme.com",
          compress: true,
          httpsRedirect: true,
          name: "",
          path: null,
          primary: false,
          proxied: false,
          redirect: null,
          service: "app",
          stripPrefix: true,
          targetPort: 8080,
          www: "none",
        },
      ],
    })
  })

  it("reads the databases it makes and what its App gets for each", () => {
    const file = read({
      databases: {
        main: { brick: "mysql", inputs: { version: "8.4" } },
        cache: { brick: "valkey" },
      },
      connect: {
        main: {
          DB_HOST: "{{ host }}:{{port}}",
          DATABASE_URL: "{{ connection }}",
        },
      },
      environment: { LEVEL: "info" },
    })
    assert.deepEqual(file.databases, {
      cache: { brick: "valkey", inputs: {} },
      main: { brick: "mysql", inputs: { version: "8.4" } },
    })
    assert.deepEqual(file.connect, {
      main: {
        DATABASE_URL: "{{ connection }}",
        DB_HOST: "{{ host }}:{{port}}",
      },
    })
  })

  it("refuses what a database can't give, or a variable set twice", () => {
    const databases = { main: { brick: "mysql" } }
    for (const connect of [
      { cache: { DB_HOST: "{{ host }}" } },
      { main: { DB_HOST: "{{ secret }}" } },
      { main: { DB_HOST: "{{ host }" } },
      { main: { DB_HOST: "{{ host }}\nEVIL=1" } },
      { main: { LEVEL: "{{ host }}" } },
    ]) {
      assert.isNotNull(
        problem({ connect, databases, environment: { LEVEL: "info" } }),
        JSON.stringify(connect)
      )
    }
    assert.isNotNull(problem({ databases: { Main: { brick: "mysql" } } }))
    assert.isNotNull(
      problem({ databases: { main: { brick: "mysql", root: "x" } } })
    )
  })

  it("refuses a file that doesn't say its format, or says another", () => {
    const unsaid = readKilnFile({ build })
    assert.include("problem" in unsaid ? unsaid.problem : "", "kiln.file/v1")
    for (const other of ["kiln.file/v2", "kiln.brick/v2", 1]) {
      assert.isNotNull(problem({ format: other }), String(other))
    }
  })

  it("refuses a file from outside the repository", () => {
    for (const file of ["../secret", "/etc/passwd", "a/../../b", "a\\b"]) {
      assert.isNotNull(
        problem({ mounts: [{ path: "/etc/app.json", file }] }),
        file
      )
    }
    assert.property(
      readKilnFile({
        format,
        build: { type: "dockerfile", path: "../Dockerfile" },
      }),
      "problem"
    )
  })
})

it("reads the raw editor format and connects only declared database keys", () => {
  const databases = { main: { brick: "mysql" } }
  const file = read({
    databases,
    environment:
      '# production\nPORT=3000\nexport NETWORK_NAME={{ var.NETWORK_NAME }}\nDB_HOST="{{ main.host }}"\n',
  })
  assert.deepEqual(file.environment, {
    PORT: "3000",
    NETWORK_NAME: "{{ var.NETWORK_NAME }}",
  })
  assert.deepEqual(file.connect, { main: { DB_HOST: "{{ host }}" } })
  assert.isNotNull(
    problem({ databases, environment: "DB_HOST={{ database.other.host }}" })
  )
  assert.isNotNull(
    problem({ databases, environment: "DB_PASS={{ main.bad }}" })
  )
  assert.isNotNull(problem({ databases, environment: "DB_PASS={{ var. }}" }))
  assert.isNotNull(problem({ environment: "BAD LINE" }))
  assert.isNotNull(problem({ environment: "X=one\nX=two" }))
  assert.isNotNull(problem({ environment: "__proto__=x" }))
  assert.isNotNull(
    problem({
      databases,
      environment: "DB_PASS={{ main.password }}",
      connect: { main: { DB_PASS: "abc" } },
    })
  )
})
