import { AsyncLocalStorage } from "node:async_hooks"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"

import { documentRead, inDocument, withDocumentReads } from "./document-reads"

const page = (method = "GET", signal?: AbortSignal) =>
  new Request("https://hearth.test/backups/runs", {
    method,
    signal,
    headers: { accept: "text/html" },
  })

it("loaders share results while other pages and writes read fresh data", async () => {
  let value = "before"
  const read = documentRead(Effect.sync(() => value))
  const load = () => Effect.runPromise(inDocument(read))
  await withDocumentReads(page(), async () => {
    assert.strictEqual(await load(), "before")
    value = "after"
    assert.strictEqual(await load(), "before")
    assert.strictEqual(await withDocumentReads(page(), load), "after")
  })
  await withDocumentReads(page("POST"), async () => {
    assert.strictEqual(await load(), "after")
    value = "updated"
    assert.strictEqual(await load(), "updated")
  })
})

it("work that inherits a finished or aborted page's context reads fresh data", async () => {
  let value = "before"
  const read = documentRead(Effect.sync(() => value))
  const load = () => Effect.runPromise(inDocument(read))
  const later = await withDocumentReads(page(), async () => {
    assert.strictEqual(await load(), "before")
    const captured = inDocument(read)
    return AsyncLocalStorage.bind(() =>
      Promise.all([load(), Effect.runPromise(captured)])
    )
  })
  value = "after"
  assert.deepStrictEqual(await later(), ["after", "after"])
  const controller = new AbortController()
  await withDocumentReads(page("GET", controller.signal), async () => {
    assert.strictEqual(await load(), "after")
    controller.abort()
    value = "updated"
    assert.strictEqual(await load(), "updated")
  })
})

it("a transient failure can be retried by a later loader on the same page", async () => {
  let available = false
  const read = documentRead(
    Effect.suspend(() =>
      available ? Effect.succeed("ready") : Effect.fail("offline")
    )
  )
  await withDocumentReads(page(), async () => {
    assert.strictEqual(
      await Effect.runPromise(Effect.flip(inDocument(read))),
      "offline"
    )
    available = true
    assert.strictEqual(await Effect.runPromise(inDocument(read)), "ready")
  })
})
