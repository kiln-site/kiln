import { describe, expect, it } from "vite-plus/test"

import {
  appBrickDeploy,
  appBrickProblem,
  brickInstallAnswers,
} from "./app-bricks"
import { brickRecipeSchema } from "./brick-recipe"

const metadata = {
  id: "example",
  name: "Example",
  summary: "An example.",
  author: "Kiln",
}

const recipe = (parts: Record<string, unknown>) =>
  brickRecipeSchema.parse({
    format: "kiln.brick/v2",
    kind: "app",
    metadata,
    ...parts,
  })

describe("an App Brick", () => {
  it("sets the variables its answers make, a secret Kiln made among them", () => {
    const keyed = recipe({
      inputs: [
        { key: "mode", label: "Mode", type: "text", default: "production" },
        { key: "key", label: "Key", type: "secret", generate: true },
      ],
      deploy: {
        type: "image",
        image: "nginx:1",
        env: { MODE: "{{ mode }}", SECRET_KEY: "{{ key }}" },
      },
    })
    // Kept as they stand at install, a default among them, and a secret
    // made once: one given, as when it is installed again, is kept.
    const made = brickInstallAnswers(keyed, {}, () => "made-once")
    expect(made).toEqual({ key: "made-once", mode: "production" })
    expect(brickInstallAnswers(keyed, made, () => "another")).toEqual(made)
    expect(appBrickDeploy(keyed, made)).toEqual({
      deploy: {
        environment: { MODE: "production", SECRET_KEY: "made-once" },
        image: "nginx:1",
        type: "image",
        volumes: [],
      },
    })
    // Never deployed with the secret's template left in its place.
    expect(appBrickDeploy(keyed, {})).toEqual({
      problem: "SECRET_KEY needs an answer this Brick wasn't given",
    })
    expect(appBrickDeploy(keyed, { ...made, mode: "a\nADMIN=1" })).toEqual({
      problem: "MODE can't hold a line break",
    })
  })

  // A command line and a group's template only ever give text. Read by
  // the input, not by how it looks: a version stays the text it is.
  it("reads an answer given as text as its input holds it, and guesses at none", () => {
    const typed = recipe({
      inputs: [
        { key: "rate", label: "Rate", type: "number" },
        { key: "debug", label: "Debug", type: "boolean" },
        { key: "version", label: "Version", type: "text" },
      ],
      deploy: { type: "image", image: "nginx:{{ version }}" },
    })
    expect(
      brickInstallAnswers(
        typed,
        // A small number is shown with an exponent, as a template fills it.
        { debug: "true", rate: String(1e-7), version: "1.27" },
        () => ""
      )
    ).toEqual({ debug: true, rate: 1e-7, version: "1.27" })
    expect(
      appBrickDeploy(typed, { debug: "yes", rate: "0.5", version: "1.27" })
    ).toEqual({ problem: "Debug must be a boolean" })
    expect(
      appBrickDeploy(typed, { debug: true, rate: "0.5 ", version: "1.27" })
    ).toEqual({ problem: "Rate must be a number" })
  })

  // The Relay splits an App's start command into arguments again, so what
  // a Brick's arguments are written as must read back as exactly those.
  it("writes its start command as a line that keeps each argument whole", () => {
    const started = (command: Array<string>) =>
      appBrickDeploy(
        recipe({ deploy: { type: "image", image: "nginx:1", command } }),
        {}
      )
    expect(started(["serve", "--port", "8080"])).toMatchObject({
      deploy: { command: "serve --port 8080" },
    })
    expect(started(["sh", "-c", "echo it's \"up\"", ""])).toMatchObject({
      deploy: { command: `sh -c 'echo it'\\''s "up"' ''` },
    })
    expect(started([])).not.toHaveProperty("deploy.command")
    expect(
      appBrickProblem(
        recipe({
          deploy: { type: "image", image: "nginx:1", command: ["a\nb"] },
        })
      )
    ).toBe("An App Brick's start command can't hold a line break")
    // One an App's configuration couldn't keep whole is refused, not cut.
    expect(
      appBrickProblem(
        recipe({
          deploy: {
            type: "image",
            image: "nginx:1",
            command: ["a".repeat(2_048), "b".repeat(2_048)],
          },
        })
      )
    ).toBe("This Brick's start command is longer than an App's can be")
  })

  // What a Brick carries is run as it is written. Filled in, an answer
  // with a `$` or a quote in it could change what the file says, and a
  // secret would be kept in the file.
  it("deploys the file it carries as written, its answers reaching it as variables", () => {
    const compose =
      'services:\n  web:\n    image: site:2\n    environment:\n      KEY: "${KEY}"\n      NOTE: "{{ key }}"\n'
    expect(
      appBrickDeploy(
        recipe({
          inputs: [{ key: "key", label: "Key", type: "secret", generate: true }],
          deploy: { type: "compose", compose, env: { KEY: "{{ key }}" } },
        }),
        { key: "made$once" }
      )
    ).toEqual({
      deploy: {
        content: compose,
        environment: { KEY: "made$once" },
        path: "",
        type: "compose",
        volumes: [],
      },
    })
    expect(
      appBrickDeploy(
        recipe({ deploy: { type: "dockerfile", dockerfile: "FROM nginx:1\n" } }),
        {}
      )
    ).toMatchObject({ deploy: { content: "FROM nginx:1\n", type: "dockerfile" } })
  })

  it("keeps the folders it names, each a path a volume can be mounted at", () => {
    const keeping = (volumes: ReadonlyArray<string>) =>
      recipe({ deploy: { type: "image", image: "nginx:1", volumes } })
    expect(
      appBrickDeploy(keeping(["/var/www/html", "/var/www/html/uploads"]), {})
    ).toMatchObject({
      deploy: { volumes: ["/var/www/html", "/var/www/html/uploads"] },
    })
    // Nothing that names a mount's options, climbs out of its folder, takes
    // the whole container, or is the same folder written another way.
    for (const folder of [
      "/data:ro",
      "/data/../etc",
      "/",
      "/data/",
      "//data",
      "/a\n/b",
    ]) {
      expect(appBrickProblem(keeping([folder]))).toBe(
        `An App Brick keeps folders by their path, such as /data (${folder})`
      )
    }
    expect(appBrickProblem(keeping(["/data", "/data"]))).toBe(
      "An App Brick keeps each folder once (/data)"
    )
  })
})
