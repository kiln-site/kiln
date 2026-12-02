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
