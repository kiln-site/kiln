import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { afterAll, beforeAll, vi } from "vite-plus/test"

import { getGitHubRepositoryEffect } from "@/effect/github-api"
import { readKilnFileAtEffect } from "@/lib/kiln-file.server"
import { usable } from "@/server/kiln-file.server"

import { cliRefusal } from "./errors.server"

// What GitHub answers a request with, and what a repository's file holds,
// are someone else's words. Hearth's pages show them to whoever is fixing
// the file; the CLI is told only what Hearth wrote.

const marker = "kiln-marker-7f3a"
// A key given twice, which the parser names in its account.
const twice = `format: kiln.file/v1\nenvironment:\n  ${marker}: a\n  ${marker}: b\n`

// A file that parses, with a limit below what a container needs.
const small = `format: kiln.file/v1\nbuild: { type: dockerfile, path: Dockerfile }\nlimits: { memory: 1K }\n`

const file = (text: string) =>
  Response.json({
    content: Buffer.from(text).toString("base64"),
    encoding: "base64",
    size: text.length,
    type: "file",
  })

const github = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  switch (url.pathname) {
    case "/repos/octo/odd":
      return Response.json(
        { message: `Blocked for ${marker}` },
        { status: 451 }
      )
    case "/repos/octo/site/contents/kiln.yaml":
      return file(twice)
    case "/repos/octo/site/contents/kiln.yml":
      return file(small)
    default:
      return Response.json({ message: `No ${marker}` }, { status: 404 })
  }
})

// Effect's fetch client keeps the first `fetch` it sees.
beforeAll(() => {
  vi.stubGlobal("fetch", github)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe("what the CLI is told of someone else's words", () => {
  it.effect("says a refusal of GitHub's in Hearth's words, or nothing", () =>
    Effect.gen(function* () {
      const odd = yield* getGitHubRepositoryEffect("token", "octo/odd").pipe(
        Effect.flip
      )
      // GitHub's own message is in it, for Hearth's pages.
      assert.include(odd.message, marker)
      assert.isNull(cliRefusal(odd))

      const gone = cliRefusal(
        yield* getGitHubRepositoryEffect("token", "octo/gone").pipe(Effect.flip)
      )
      assert.strictEqual(gone?._tag, "CliNotFound")
      assert.notInclude(gone?.message, marker)
    })
  )

  it.effect("says where a Kiln file is wrong, and nothing it holds", () =>
    Effect.gen(function* () {
      const unusable = (path: string) =>
        readKilnFileAtEffect("token", "octo/site", path, "main").pipe(
          Effect.flatMap((read) => usable(read, "octo/site")),
          Effect.flip
        )
      // One its parser can't read, and one that sets what it can't: the
      // whole account quotes the file, for Hearth's pages.
      for (const [path, said, quoted] of [
        ["kiln.yaml", "kiln.yaml: It isn't valid YAML at line 4", marker],
        ["kiln.yml", "kiln.yml: limits: memory is below", "1K"],
      ] as const) {
        const refused = yield* unusable(path)
        assert.include(refused.message, quoted)
        const refusal = cliRefusal(refused)
        assert.strictEqual(refusal?._tag, "CliConflict")
        assert.include(refusal?.message, said)
        assert.notInclude(refusal?.message, quoted)
      }
    })
  )
})
