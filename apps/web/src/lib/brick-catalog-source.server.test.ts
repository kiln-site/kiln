import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import {
  loadBrickCatalogSource,
  loadBrickSource,
} from "./brick-catalog-source.server"

// The network is the only fake: what each HTTPS address answers, a document
// or a redirect, and which were asked for.
const remote = vi.hoisted(() => ({
  answers: new Map<string, string | { redirect: string }>(),
  asked: [] as Array<string>,
}))
vi.mock("node:https", async (importOriginal) => {
  const { PassThrough } = await import("node:stream")
  return {
    ...(await importOriginal<typeof import("node:https")>()),
    get: (
      url: URL,
      _options: unknown,
      respond: (response: unknown) => void
    ) => {
      remote.asked.push(url.href)
      const answer = remote.answers.get(url.href)
      const response = Object.assign(new PassThrough(), {
        headers:
          typeof answer === "object" ? { location: answer.redirect } : {},
        statusCode:
          answer === undefined ? 404 : typeof answer === "string" ? 200 : 302,
      })
      queueMicrotask(() => {
        respond(response)
        response.end(typeof answer === "string" ? answer : "")
      })
      return { once: () => undefined }
    },
  }
})

describe("where a Brick is read from", () => {
  it("is never this machine, a private address or plain HTTP", async () => {
    await expect(
      loadBrickCatalogSource("file:///tmp/catalog.yml")
    ).rejects.toThrow("Personal catalogs must use HTTPS")
    await expect(
      loadBrickCatalogSource("https://[::ffff:7f00:1]/catalog.yml")
    ).rejects.toThrow("private or reserved address")
    for (const link of [
      "file:///etc/kiln/brick.yml",
      "http://bricks.test/site.yml",
    ]) {
      await expect(loadBrickSource(link)).rejects.toThrow("HTTPS")
    }
  })
})

// A Brick can keep the Compose file or Dockerfile it runs beside its
// recipe. Hearth reads it when it loads the catalog, so it must be a file
// of that catalog and nothing else on the machine Hearth runs on.
describe("a file a Brick carries beside its recipe", () => {
  const directories: Array<string> = []
  afterEach(async () => {
    for (const directory of directories.splice(0)) {
      await rm(directory, { force: true, recursive: true })
    }
  })
  const index =
    "format: kiln.catalog/v1\nname: Test\nrecipes:\n  - bricks/stack.yml\n"
  const recipe = (file: string) =>
    [
      "format: kiln.brick/v2",
      "kind: app",
      "metadata: { id: stack, name: Stack, summary: An example., author: Kiln }",
      "deploy:",
      "  type: compose",
      `  file: ${file}`,
      "",
    ].join("\n")
  const catalog = async (file: string) => {
    const root = await mkdtemp(join(tmpdir(), "kiln-catalog-"))
    directories.push(root)
    await mkdir(join(root, "catalog", "bricks"), { recursive: true })
    await writeFile(join(root, "outside.yaml"), "services: {}\n")
    await writeFile(join(root, "catalog", "bricks", "stack.yml"), recipe(file))
    await writeFile(join(root, "catalog", "bricks.yml"), index)
    return pathToFileURL(join(root, "catalog", "bricks.yml")).href
  }

  it("is refused from outside its recipe's folder", async () => {
    for (const elsewhere of [
      "../../outside.yaml",
      "../outside.yaml",
      "https://example.com/compose.yaml",
    ]) {
      await expect(
        loadBrickCatalogSource(await catalog(elsewhere), { allowFile: true })
      ).rejects.toThrow("isn't beside its recipe")
    }
  })

  // A catalog on the web is read at one address, often a commit of a
  // repository. Its Brick's file is read there too: not from another
  // repository on the same host, straight or by a redirect.
  const published = (file: string) => {
    const root = "https://bricks.test/acme/catalog/1f0e"
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(`${root}/bricks.yml`, index)
    remote.answers.set(`${root}/bricks/stack.yml`, recipe(file))
    remote.answers.set(
      "https://bricks.test/someone/else/main/compose.yaml",
      "services:\n  web:\n    image: ghcr.io/someone/else:latest\n"
    )
    remote.answers.set(`${root}/bricks/moved.yaml`, {
      redirect: "https://bricks.test/someone/else/main/compose.yaml",
    })
    return `${root}/bricks.yml`
  }

  it("is never read from another repository on its catalog's host", async () => {
    const elsewhere = "https://bricks.test/someone/else/main/compose.yaml"
    await expect(
      loadBrickCatalogSource(
        published("../../../../someone/else/main/compose.yaml")
      )
    ).rejects.toThrow("isn't beside its recipe")
    await expect(
      loadBrickCatalogSource(published("./moved.yaml"))
    ).rejects.toThrow("redirected somewhere else")
    expect(remote.asked).not.toContain(elsewhere)
  })
})

// GitHub serves any commit of a repository's forks at the repository's own
// address, so a catalog there is only ever read at a commit the repository
// itself published, and lists no recipe from anywhere else.
describe("a catalog on GitHub", () => {
  const published = "a".repeat(40)
  const forked = "f".repeat(40)
  const api = "https://api.github.com/repos/billy/bricks"
  const raw = "https://raw.githubusercontent.com/billy/bricks"
  const github = (recipe = "bricks/paper.yml") => {
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(`${api}/commits/HEAD`, `{"sha":"${published}"}`)
    // What GitHub answers for a pull request.
    remote.answers.set(`${api}/commits/pull`, `{"sha":"${forked}"}`)
    remote.answers.set(
      `${raw}/${published}/catalog.yml`,
      `format: kiln.catalog/v1\nname: Billy's\nrecipes:\n  - ${recipe}\n`
    )
  }

  it("is never read at a commit by its ID, or at a pull request's", async () => {
    // Nor by anything Git reads as a way to reach one.
    for (const commit of [
      forked,
      forked.slice(0, 7),
      `${forked}~0`,
      `${forked}^0`,
      "main@{1}",
    ]) {
      github()
      await expect(
        loadBrickCatalogSource(`${raw}/${commit}/catalog.yml`)
      ).rejects.toThrow("not a commit")
      expect(remote.asked).toEqual([])
    }
    github()
    await expect(
      loadBrickCatalogSource(`${raw}/pull/catalog.yml`)
    ).rejects.toThrow("isn't a branch or tag of billy/bricks")
    expect(remote.asked.filter((asked) => asked.startsWith(raw))).toEqual([])
  })

  it("lists no recipe from another repository, nor from another commit of its own", async () => {
    for (const elsewhere of [
      `https://raw.githubusercontent.com/kiln-site/kiln/${forked}/paper.yml`,
      `${raw}/${forked}/bricks/paper.yml`,
      `../../../kiln-site/kiln/${forked}/paper.yml`,
    ]) {
      github(elsewhere)
      await expect(loadBrickCatalogSource("billy/bricks")).rejects.toThrow(
        "listed by a catalog of its own repository"
      )
      expect(remote.asked.filter((asked) => asked.includes(forked))).toEqual([])
    }
  })
})

// What is installed from a link on GitHub is offered the revisions its
// repository publishes, so a fork's commit must never pass for one.
describe("a Brick read from a link of its own on GitHub", () => {
  it("is never read at a commit or a pull request, which a fork's can be", async () => {
    const forked = "f".repeat(40)
    const raw = "https://raw.githubusercontent.com/billy/bricks"
    remote.asked.length = 0
    for (const link of [
      `${raw}/${forked}/site.yml`,
      `${raw}/${forked.slice(0, 8)}/site.yml`,
      `${raw}/${forked}~0/site.yml`,
      `${raw}/refs/pull/7/head/site.yml`,
      `https://github.com/billy/bricks/blob/${forked}/site.yml`,
      // The same host, written with the dot a name may end in.
      `https://raw.githubusercontent.com./billy/bricks/${forked}/site.yml`,
    ]) {
      await expect(loadBrickSource(link)).rejects.toThrow("not at a commit")
    }
    expect(remote.asked).toEqual([])
  })
})
