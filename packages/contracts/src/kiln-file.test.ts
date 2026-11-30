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
    })
    assert.deepEqual(file, {
      build: { path: "Dockerfile", type: "dockerfile" },
      command: "npm start",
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
    })
  })

  it("sets nothing it doesn't say", () => {
    assert.deepEqual(read(), {
      build: { path: "Dockerfile", type: "dockerfile" },
      environment: {},
      limits: {},
      mounts: [],
      ports: [],
    })
  })

  it("refuses a file that doesn't say its format, or says another", () => {
    const unsaid = readKilnFile({ build })
    assert.include("problem" in unsaid ? unsaid.problem : "", "kiln.file/v1")
    for (const other of ["kiln.file/v2", "kiln.brick/v2", 1]) {
      assert.isNotNull(problem({ format: other }), String(other))
    }
  })

  it("refuses a key it doesn't know, wherever it is", () => {
    assert.include(problem({ enviroment: {} }) ?? "", "enviroment")
    assert.isNotNull(problem({ limits: { memroy: "1G" } }))
    assert.isNotNull(
      problem({ mounts: [{ path: "/data", volume: "data", readonly: true }] })
    )
    assert.isNotNull(
      problem({ ports: [{ containerPort: 80, hostPort: 80, x: 1 }] })
    )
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

  it("refuses a mount that isn't one thing at one path", () => {
    // Two sources, none, two at one path, and a path that isn't one.
    for (const mounts of [
      [{ path: "/data", volume: "data", host: "/srv" }],
      [{ path: "/data" }],
      [
        { path: "/data", volume: "data" },
        { path: "/data", content: "" },
      ],
      [{ path: "data", volume: "data" }],
      [{ path: "/data", volume: "My Data" }],
      [{ path: "/data", host: "srv/data" }],
    ]) {
      assert.isNotNull(problem({ mounts }), JSON.stringify(mounts))
    }
  })

  it("refuses a port published twice, and a variable of more than a line", () => {
    assert.include(
      problem({
        ports: [
          { containerPort: 80, hostPort: 80 },
          { containerPort: 80, hostPort: 8080 },
        ],
      }) ?? "",
      "twice"
    )
    assert.isNotNull(problem({ ports: [{ containerPort: 0, hostPort: 80 }] }))
    assert.isNotNull(problem({ environment: { KEY: "a\nb" } }))
    assert.isNotNull(problem({ environment: { "BAD-NAME": "a" } }))
    // More variables than an App can keep track of having been set.
    const variables = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`V${index}`, "1"])
      )
    assert.isNull(problem({ environment: variables(1_024) }))
    assert.include(
      problem({ environment: variables(1_025) }) ?? "",
      "Too many variables"
    )
  })

  it("reads limits for one container, and by service for Compose", () => {
    const compose = readKilnFile({
      format,
      build: { type: "compose", path: "compose.yaml" },
      limits: { services: { web: { memory: "1G" } } },
      mounts: [{ path: "/data", volume: "data", service: "web" }],
    })
    assert.deepEqual("file" in compose && compose.file.limits, {
      web: { memoryBytes: 1024 ** 3 },
    })
    // Too little to run on, or more than could ever be given.
    for (const memory of ["1M", "99999999999T"]) {
      assert.isNotNull(problem({ limits: { memory } }), memory)
    }
    assert.isNotNull(problem({ limits: { services: { web: { cpu: 1 } } } }))
    // A service named as no Compose file names one.
    const misnamed = readKilnFile({
      format,
      build: { type: "compose", path: "compose.yaml" },
      limits: { services: { "web service": { cpu: 1 } } },
    })
    assert.include(
      "problem" in misnamed ? misnamed.problem : "",
      "isn't a Compose service's name"
    )
    assert.isNotNull(
      problem({ mounts: [{ path: "/d", volume: "d", service: "web" }] })
    )
  })

  it("leaves to a Compose file what Hearth leaves to it", () => {
    for (const part of [
      { command: "npm start" },
      { healthcheck: { command: "true" } },
      { ports: [{ containerPort: 80, hostPort: 80 }] },
      { limits: { memory: "1G" } },
    ]) {
      const result = readKilnFile({
        format,
        build: { type: "compose", path: "compose.yaml" },
        ...part,
      })
      assert.property(result, "problem", JSON.stringify(part))
    }
  })
})
