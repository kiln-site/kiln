import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import {
  loadBrickCatalogSource,
  loadBrickSource,
  resolveBrickLink,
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

describe("Hearth Brick catalogs", () => {
  it("does not allow personal file catalogs", async () => {
    await expect(
      loadBrickCatalogSource("file:///tmp/catalog.yml")
    ).rejects.toThrow("Personal catalogs must use HTTPS")
  })

  it("blocks IPv4-mapped private catalog addresses", async () => {
    await expect(
      loadBrickCatalogSource("https://[::ffff:7f00:1]/catalog.yml")
    ).rejects.toThrow("private or reserved address")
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
  const catalog = async (file: string) => {
    const root = await mkdtemp(join(tmpdir(), "kiln-catalog-"))
    directories.push(root)
    await mkdir(join(root, "catalog", "bricks"), { recursive: true })
    await writeFile(join(root, "outside.yaml"), "services: {}\n")
    await writeFile(
      join(root, "catalog", "bricks", "stack.kiln.compose.yaml"),
      "services:\n  web:\n    image: ghcr.io/acme/site:1\n"
    )
    await writeFile(
      join(root, "catalog", "bricks", "stack.yml"),
      [
        "format: kiln.brick/v2",
        "kind: app",
        "metadata: { id: stack, name: Stack, summary: An example., author: Kiln }",
        "deploy:",
        "  type: compose",
        `  file: ${file}`,
        "",
      ].join("\n")
    )
    await writeFile(
      join(root, "catalog", "bricks.yml"),
      "format: kiln.catalog/v1\nname: Test\nrecipes:\n  - bricks/stack.yml\n"
    )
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
    remote.answers.set(
      `${root}/bricks.yml`,
      "format: kiln.catalog/v1\nname: Test\nrecipes:\n  - bricks/stack.yml\n"
    )
    remote.answers.set(
      `${root}/bricks/stack.yml`,
      [
        "format: kiln.brick/v2",
        "kind: app",
        "metadata: { id: stack, name: Stack, summary: An example., author: Kiln }",
        "deploy:",
        "  type: compose",
        `  file: ${file}`,
        "",
      ].join("\n")
    )
    remote.answers.set(
      `${root}/bricks/stack.kiln.compose.yaml`,
      "services:\n  web:\n    image: ghcr.io/acme/site:1\n"
    )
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
// address. A Brick is whose its address says, and an instance takes a newer
// revision from that address, so a catalog on GitHub is only ever read at a
// commit the repository itself published.
describe("a catalog on GitHub", () => {
  const published = "a".repeat(40)
  const forked = "f".repeat(40)
  const api = "https://api.github.com/repos/billy/bricks"
  const raw = "https://raw.githubusercontent.com/billy/bricks"
  const recipe = (id: string) =>
    [
      "format: kiln.brick/v2",
      "kind: game-server",
      `metadata: { id: ${id}, name: ${id}, summary: An example., author: Billy }`,
      "deploy: { type: image, image: ghcr.io/acme/game:1 }",
      "",
    ].join("\n")
  const github = (recipes: ReadonlyArray<string> = ["bricks/paper.yml"]) => {
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(`${api}/commits/HEAD`, `{"sha":"${published}"}`)
    remote.answers.set(`${api}/commits/heads/main`, `{"sha":"${published}"}`)
    remote.answers.set(`${api}/commits/tags/v1`, `{"sha":"${published}"}`)
    // What GitHub answers for any commit of a fork, and for a pull request.
    remote.answers.set(`${api}/commits/${forked}`, `{"sha":"${forked}"}`)
    remote.answers.set(`${api}/commits/pull`, `{"sha":"${forked}"}`)
    for (const commit of [published, forked]) {
      remote.answers.set(
        `${raw}/${commit}/catalog.yml`,
        [
          "format: kiln.catalog/v1",
          "name: Billy's",
          "recipes:",
          ...recipes.map((entry) => `  - ${entry}`),
          "",
        ].join("\n")
      )
      remote.answers.set(`${raw}/${commit}/bricks/paper.yml`, recipe("paper"))
    }
  }
  const sources = async (catalog: string) =>
    (await loadBrickCatalogSource(catalog)).snapshot.bricks.map(
      (brick) => brick.source
    )

  it("is never read at a commit by its ID, or at a pull request's", async () => {
    // Nor by anything Git reads as a way to reach one.
    for (const commit of [
      forked,
      forked.slice(0, 7),
      published,
      `${forked}~0`,
      `${forked}^0`,
      "main~1",
      "main@{1}",
    ]) {
      github()
      await expect(sources(`${raw}/${commit}/catalog.yml`)).rejects.toThrow(
        "not a commit"
      )
      expect(remote.asked).toEqual([])
    }
    // A pull request's ref holds a fork's commits; only branches and tags
    // are looked up by name.
    github()
    await expect(sources(`${raw}/pull/catalog.yml`)).rejects.toThrow(
      "isn't a branch or tag of billy/bricks"
    )
    expect(remote.asked.filter((asked) => asked.startsWith(raw))).toEqual([])
  })

  it("lists no recipe from another repository on GitHub, nor from another commit of its own", async () => {
    const theirs = `https://raw.githubusercontent.com/kiln-site/kiln/${forked}/apps/bricks/bricks/paper.yml`
    for (const elsewhere of [
      theirs,
      `${raw}/${forked}/bricks/paper.yml`,
      `../../../kiln-site/kiln/${forked}/apps/bricks/bricks/paper.yml`,
    ]) {
      github([elsewhere])
      remote.answers.set(theirs, recipe("paper"))
      await expect(sources("billy/bricks")).rejects.toThrow(
        "listed by a catalog of its own repository"
      )
      expect(remote.asked.filter((asked) => asked.includes(forked))).toEqual([])
    }
    // Nor does a catalog kept anywhere else.
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(
      "https://bricks.test/billy/catalog.yml",
      `format: kiln.catalog/v1\nname: Billy's\nrecipes:\n  - ${theirs}\n`
    )
    remote.answers.set(theirs, recipe("paper"))
    await expect(
      sources("https://bricks.test/billy/catalog.yml")
    ).rejects.toThrow("listed by a catalog of its own repository")
    expect(remote.asked).not.toContain(theirs)
  })
})

// A Brick from a link of its own is in no catalog. Hearth reads an App's
// itself, with the file it carries, which is held to its recipe's folder
// as a catalog's is.
describe("a Brick read from a link of its own", () => {
  const link = "https://bricks.test/alice/site/site.yml"
  const recipe = (file: string) =>
    [
      "format: kiln.brick/v2",
      "kind: app",
      "metadata: { id: site, name: Site, summary: An example., author: Alice }",
      "deploy:",
      "  type: compose",
      `  file: ${file}`,
      "",
    ].join("\n")
  const serve = (file: string) => {
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(link, recipe(file))
    remote.answers.set(
      "https://bricks.test/alice/site/site.kiln.compose.yaml",
      "services:\n  web:\n    image: ghcr.io/alice/site:1\n"
    )
    remote.answers.set(
      "https://bricks.test/alice/secrets.yaml",
      "services:\n  web:\n    image: ghcr.io/alice/other:1\n"
    )
  }

  it("carries nothing from outside its recipe's folder, and is read over HTTPS only", async () => {
    serve("../secrets.yaml")
    await expect(loadBrickSource(link)).rejects.toThrow(
      "isn't beside its recipe"
    )
    expect(remote.asked).not.toContain("https://bricks.test/alice/secrets.yaml")
    for (const elsewhere of [
      "file:///etc/kiln/brick.yml",
      "http://bricks.test/alice/site/site.yml",
      "bricks/site.yml",
    ]) {
      await expect(loadBrickSource(elsewhere)).rejects.toThrow("HTTPS")
    }
  })
})

// What is installed from a link on GitHub is known by its repository and
// path, and is offered that Brick's revisions from a catalog. So the link
// names a branch or a tag, and is read at the commit that is at.
describe("a Brick read from a link of its own on GitHub", () => {
  const published = "a".repeat(40)
  const forked = "f".repeat(40)
  const raw = "https://raw.githubusercontent.com/billy/bricks"
  const recipe = [
    "format: kiln.brick/v2",
    "kind: app",
    "metadata: { id: site, name: Site, summary: An example., author: Billy }",
    "deploy:",
    "  type: compose",
    "  file: ./site.kiln.compose.yaml",
    "",
  ].join("\n")
  const serve = () => {
    remote.asked.length = 0
    remote.answers.clear()
    remote.answers.set(
      "https://api.github.com/repos/billy/bricks/commits/heads/main",
      `{"sha":"${published}"}`
    )
    // The branch has moved on since: the file beside the recipe must come
    // from the commit the recipe did.
    remote.answers.set(`${raw}/${published}/site.yml`, recipe)
    remote.answers.set(
      `${raw}/${published}/site.kiln.compose.yaml`,
      "services:\n  web:\n    image: ghcr.io/billy/site:1\n"
    )
    remote.answers.set(`${raw}/${forked}/site.yml`, recipe)
  }

  it("is read at the commit its branch or tag is at, and goes by its raw address", async () => {
    // However the link is written, it is one Brick: whose it is and which
    // come from that address.
    for (const link of [
      `${raw}/main/site.yml`,
      `${raw}/refs/heads/main/site.yml`,
      "https://github.com/billy/bricks/blob/main/site.yml",
    ]) {
      serve()
      const brick = await loadBrickSource(link)
      expect(brick.source).toBe(`${raw}/main/site.yml`)
      expect(brick.deploy).toEqual({
        compose: "services:\n  web:\n    image: ghcr.io/billy/site:1\n",
        type: "compose",
      })
      expect(remote.asked.filter((asked) => asked.startsWith(raw))).toEqual([
        `${raw}/${published}/site.yml`,
        `${raw}/${published}/site.kiln.compose.yaml`,
      ])
      // The address it is kept by is one Kiln takes, and reads the same.
      expect((await resolveBrickLink(brick.source)).read.href).toBe(
        `${raw}/${published}/site.yml`
      )
    }
  })

  it("is never read at a commit or a pull request, which a fork's can be", async () => {
    // GitHub serves a pull request's commits at the repository's address.
    remote.answers.set(`${raw}/refs/pull/7/head/site.yml`, recipe)
    for (const link of [
      `${raw}/${forked}/site.yml`,
      `${raw}/${forked.slice(0, 8)}/site.yml`,
      `${raw}/${forked}~0/site.yml`,
      `${raw}/refs/pull/7/head/site.yml`,
      `${raw}/refs/remotes/origin/main/site.yml`,
      // A branch called `refs` would be kept at an address that reads as
      // a ref spelled out: another recipe's, or none.
      `${raw}/refs/heads/refs/site.yml`,
      `${raw}/refs/heads/refs/heads/main/site.yml`,
      `https://github.com/billy/bricks/blob/${forked}/site.yml`,
      // The same host, written with the dot a name may end in.
      `https://raw.githubusercontent.com./billy/bricks/${forked}/site.yml`,
      "https://github.com/billy/bricks/blob/refs/pull/7/head/site.yml",
    ]) {
      serve()
      await expect(resolveBrickLink(link)).rejects.toThrow("not at a commit")
      await expect(loadBrickSource(link)).rejects.toThrow("not at a commit")
      expect(remote.asked).toEqual([])
    }
  })
})

describe("Brick version requirements", () => {
  const root = "https://bricks.test/versions/"
  const url = root + "index.yml"
  const future = "999.0.0-nightly.20261216.034036"
  const current = `format: kiln.brick/v2
kind: app
metadata: { id: example, name: Example, summary: Example., author: Kiln }
deploy: { type: image, image: acme/example:1 }
`
  it("loads the previous revision without needing newer recipes to be readable", async () => {
    remote.answers.set(
      url,
      `format: kiln.catalog/v2
recipes:
  - { id: example, name: Example, revision: 1, recipe: current.yml }
  - { id: example, name: Example, revision: 2, recipe: missing.yml, minKilnVersion: ${future} }
  - { id: new, name: New, revision: 1, recipe: new.yml, minKilnVersion: ${future} }
`
    )
    remote.answers.set(root + "current.yml", current)
    const { snapshot, unavailable } = await loadBrickCatalogSource(url)
    expect(snapshot.bricks.map((brick) => brick.metadata.id)).toEqual([
      "example",
    ])
    expect(unavailable.map((item) => item.id)).toEqual(["new"])
  })

  it("checks the recipe itself for direct links and legacy catalogs before decoding future fields", async () => {
    remote.answers.set(
      url,
      "format: kiln.catalog/v1\nrecipes: [current.yml, future.yml]\n"
    )
    remote.answers.set(root + "current.yml", current)
    remote.answers.set(
      root + "future.yml",
      `format: kiln.brick/v3
metadata: { id: new, minKilnVersion: ${future} }
unrecognized: true
`
    )
    const { snapshot } = await loadBrickCatalogSource(url)
    expect(snapshot.bricks.map((brick) => brick.metadata.id)).toEqual([
      "example",
    ])
    await expect(loadBrickSource(root + "future.yml")).rejects.toThrow(future)
  })

  it("rejects a recipe whose index omits its minimum", async () => {
    remote.answers.set(
      url,
      `format: kiln.catalog/v2
recipes:
  - { id: example, name: Example, revision: 1, recipe: current.yml }
`
    )
    remote.answers.set(
      root + "current.yml",
      current.replace("id: example", `id: example, minKilnVersion: ${future}`)
    )
    await expect(loadBrickCatalogSource(url)).rejects.toThrow("catalog entry")
  })

  it("rejects a recipe whose indexed revision is wrong", async () => {
    remote.answers.set(
      url,
      `format: kiln.catalog/v2
recipes:
  - { id: example, name: Example, revision: 2, recipe: current.yml }
`
    )
    remote.answers.set(root + "current.yml", current)
    await expect(loadBrickCatalogSource(url)).rejects.toThrow("catalog entry")
  })
})
