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
const unclosed = `format: kiln.file/v1\nenvironment: { TOKEN: ${marker}\n`

const github = vi.fn(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  switch (url.pathname) {
    case "/repos/octo/odd":
      return Response.json(
        { message: `Blocked for ${marker}` },
        { status: 451 }
      )
    case "/repos/octo/site/contents/kiln.yaml":
      return Response.json({
        content: Buffer.from(unclosed).toString("base64"),
        encoding: "base64",
        size: unclosed.length,
        type: "file",
      })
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

  it.effect("says where a Kiln file can't be read, and nothing it holds", () =>
    Effect.gen(function* () {
      const unusable = yield* readKilnFileAtEffect(
        "token",
        "octo/site",
        "kiln.yaml",
        "main"
      ).pipe(
        Effect.flatMap((read) => usable(read, "octo/site")),
        Effect.flip
      )
      // The parser's account quotes the file, for Hearth's pages.
      assert.include(unusable.message, marker)
      const refusal = cliRefusal(unusable)
      assert.strictEqual(refusal?._tag, "CliConflict")
      assert.include(refusal?.message, "kiln.yaml: It isn't valid YAML")
      assert.notInclude(refusal?.message, marker)
    })
  )
})
