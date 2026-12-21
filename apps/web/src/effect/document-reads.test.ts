import { assert, it } from "@effect/vitest"
import { Effect, Ref } from "effect"

import { documentRead, inDocument, withDocumentReads } from "./document-reads"

const page = (method = "GET") =>
  new Request("https://hearth.test/backups/runs", {
    method,
    headers: { accept: "text/html" },
  })

it.effect(
  "loaders see a consistent result while later pages and writes read fresh data",
  () =>
    Effect.gen(function* () {
      const value = yield* Ref.make("before")
      const read = documentRead(Ref.get(value))
      const [first, second] = withDocumentReads(
        page(),
        () => [inDocument(read), inDocument(read)] as const
      )
      assert.strictEqual(yield* first, "before")
      yield* Ref.set(value, "after")
      const fresh = withDocumentReads(page(), () => inDocument(read))
      assert.deepStrictEqual(
        yield* Effect.all([second, fresh], { concurrency: 2 }),
        ["before", "after"]
      )
      const change = withDocumentReads(page("POST"), () => inDocument(read))
      assert.strictEqual(yield* change, "after")
      yield* Ref.set(value, "updated")
      assert.strictEqual(yield* change, "updated")
    })
)

it.effect(
  "a transient failure can be retried by a later loader on the same page",
  () =>
    Effect.gen(function* () {
      const available = yield* Ref.make(false)
      const read = documentRead(
        Ref.get(available).pipe(
          Effect.flatMap((ok) =>
            ok ? Effect.succeed("ready") : Effect.fail("offline")
          )
        )
      )
      const loader = withDocumentReads(page(), () => inDocument(read))
      assert.strictEqual(yield* Effect.flip(loader), "offline")
      yield* Ref.set(available, true)
      assert.strictEqual(yield* loader, "ready")
    })
)
