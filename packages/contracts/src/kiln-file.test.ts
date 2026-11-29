import { assert, describe, it } from "vite-plus/test"

import { brickInstallAnswers } from "./app-bricks"
import {
  kilnFileInstall,
  kilnFileUnanswered,
  readKilnFile,
  type KilnFile,
} from "./kiln-file"

// A Kiln file is written in people's repositories and read from them
// untrusted, so what it means has to hold from one release to the next.

const repository = { fullName: "acme/site" }

const document = (parts: Record<string, unknown> = {}) => ({
  format: "kiln.brick/v2",
  kind: "app",
  deploy: {
    type: "dockerfile",
    path: "Dockerfile",
    ports: [{ name: "web", port: 3000 }],
  },
  ...parts,
})

function read(parts: Record<string, unknown> = {}): KilnFile {
  const result = readKilnFile(document(parts), repository)
  if ("problem" in result) throw new Error(result.problem)
  return result.file
}

const problem = (value: unknown) => {
  const result = readKilnFile(value, repository)
  return "problem" in result ? result.problem : null
}

describe("readKilnFile", () => {
  it("reads a Brick that names itself from its repository", () => {
    const file = read({ $schema: "https://kiln.site/schema/kiln-file.json" })
    assert.equal(file.recipe.metadata.id, "site")
    assert.equal(file.recipe.metadata.name, "site")
    assert.equal(file.recipe.metadata.author, "acme")
  })

  it("keeps what the file says of itself", () => {
    const file = read({ metadata: { name: "Acme" } })
    assert.equal(file.recipe.metadata.name, "Acme")
    assert.equal(file.recipe.metadata.id, "site")
  })

  it("takes folders by path or by name, as the Brick's paths", () => {
    const file = read({
      deploy: {
        type: "dockerfile",
        path: "Dockerfile",
        volumes: ["/data", { path: "/cache", name: "cache" }],
      },
    })
    assert.deepEqual(file.volumes, [
      { path: "/data" },
      { path: "/cache", name: "cache" },
    ])
    assert.deepEqual(
      file.recipe.deploy?.type === "dockerfile"
        ? file.recipe.deploy.volumes
        : null,
      ["/data", "/cache"]
    )
  })

  it("refuses a field it doesn't know, wherever it is", () => {
    assert.include(problem(document({ setings: {} })) ?? "", "setings")
    assert.include(
      problem(document({ settings: { domain: ["a.example.com"] } })) ?? "",
      "settings"
    )
  })

  it("refuses a mounted file from outside the repository", () => {
    for (const from of ["../secret", "/etc/passwd", "a/../../b", "a\\b"]) {
      assert.isNotNull(
        problem(
          document({
            deploy: {
              type: "dockerfile",
              path: "Dockerfile",
              files: [{ path: "/etc/app.json", from }],
            },
          })
        ),
        from
      )
    }
  })

  it("refuses a mount that climbs out of its container path", () => {
    assert.isNotNull(
      problem(
        document({
          deploy: {
            type: "dockerfile",
            path: "Dockerfile",
            files: [{ path: "/etc/../x", content: "" }],
          },
        })
      )
    )
  })

  it("refuses two mounts at one path", () => {
    assert.include(
      problem(
        document({
          deploy: {
            type: "dockerfile",
            path: "Dockerfile",
            volumes: ["/data"],
            files: [{ path: "/data", content: "" }],
          },
        })
      ) ?? "",
      "mounted twice"
    )
  })

  it("refuses an image, a group, and a file with no path to build", () => {
    assert.isNotNull(
      problem(document({ deploy: { type: "image", image: "nginx" } }))
    )
    assert.isNotNull(problem({ ...document(), kind: "group" }))
    assert.isNotNull(
      problem(
        document({ deploy: { type: "dockerfile", dockerfile: "FROM a" } })
      )
    )
  })

  it("refuses a domain with no web port to route it to", () => {
    assert.include(
      problem(
        document({
          deploy: { type: "dockerfile", path: "Dockerfile" },
          settings: { domains: ["acme.com"] },
        })
      ) ?? "",
      "port"
    )
  })

  it("gives a variable the App's own address from its first domain", () => {
    const file = read({
      inputs: [{ key: "domain", label: "Domain", type: "text" }],
      deploy: {
        type: "dockerfile",
        path: "Dockerfile",
        env: { PUBLIC_URL: "{{ app.url }}/x", HOST: "{{ app.host }}" },
        ports: [{ name: "web", port: 3000 }],
      },
      settings: { domains: ["{{ domain }}"] },
    })
    const made = kilnFileInstall(file, { domain: "acme.com" })
    assert.deepEqual("install" in made && made.install.deploy.environment, {
      HOST: "acme.com",
      PUBLIC_URL: "https://acme.com/x",
    })
    assert.include(
      problem(
        document({
          deploy: {
            type: "dockerfile",
            path: "Dockerfile",
            env: { PUBLIC_URL: "{{ app.url }}" },
          },
        })
      ) ?? "",
      "settings.domains"
    )
  })

  it("reads limits for one container, and by service for Compose", () => {
    assert.deepEqual(
      read({ settings: { limits: { memory: "512M", cpu: 1.5 } } }).limits,
      { "": { cpuMillis: 1500, memoryBytes: 512 * 1024 ** 2 } }
    )
    const compose = read({
      deploy: {
        type: "compose",
        path: "compose.yaml",
        ports: [{ name: "web", port: 3000, service: "web" }],
      },
      settings: { limits: { services: { web: { memory: "1G" } } } },
    })
    assert.deepEqual(compose.limits, { web: { memoryBytes: 1024 ** 3 } })
    assert.isNotNull(
      problem(document({ settings: { limits: { memory: "1M" } } }))
    )
  })
})

describe("a Kiln file's answers", () => {
  const file = () =>
    read({
      inputs: [
        { key: "key", label: "API key", type: "secret" },
        { key: "made", label: "Made", type: "secret", generate: true },
        { key: "level", label: "Level", type: "text", default: "info" },
        { key: "tls", label: "TLS key", type: "secret", optional: true },
        { key: "domain", label: "Domain", type: "text", optional: true },
      ],
      deploy: {
        type: "dockerfile",
        path: "Dockerfile",
        env: { API_KEY: "{{ key }}", LEVEL: "{{ level }}" },
        ports: [{ name: "web", port: 3000 }],
        files: [{ path: "/run/tls.key", input: "tls" }],
      },
      settings: { domains: ["{{ domain }}"] },
    })

  it("waits only for a question nothing answers", () => {
    assert.deepEqual(
      kilnFileUnanswered(file(), {}).map(({ key }) => key),
      ["key"]
    )
    assert.deepEqual(kilnFileUnanswered(file(), { key: "k" }), [])
  })

  it("leaves out what an optional answer left blank", () => {
    const answers = brickInstallAnswers(file().recipe, { key: "k" }, () => "x")
    const made = kilnFileInstall(file(), answers)
    assert.isTrue("install" in made)
    if (!("install" in made)) return
    assert.deepEqual(made.install.domains, [])
    assert.deepEqual(made.install.files, [])
    assert.deepEqual(made.install.deploy.environment, {
      API_KEY: "k",
      LEVEL: "info",
    })
  })

  it("mounts an answer as a file, and routes an answered domain", () => {
    const made = kilnFileInstall(file(), {
      domain: "Acme.com",
      key: "k",
      level: "info",
      made: "x",
      tls: "PEM",
    })
    assert.isTrue("install" in made)
    if (!("install" in made)) return
    assert.deepEqual(made.install.files, [
      { content: "PEM", path: "/run/tls.key" },
    ])
    assert.deepEqual(made.install.domains, [
      { hostname: "acme.com", path: null, www: "none" },
    ])
  })

  it("refuses an answer that isn't a domain", () => {
    const made = kilnFileInstall(file(), {
      domain: "not a domain",
      key: "k",
      level: "info",
      made: "x",
    })
    assert.isTrue("problem" in made)
  })
})
