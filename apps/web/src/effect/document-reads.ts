import { AsyncLocalStorage } from "node:async_hooks"
import { Context, Effect } from "effect"

import { CurrentOperation } from "@/operations/current"

// A page's loaders enter the shared runtime independently. Pass the same
// document identity to each run, without making the runtime request-local.
const documents = new AsyncLocalStorage<object>()
const Document = Context.Reference<object | null>("kiln/Document", {
  defaultValue: () => null,
})

export function withDocumentReads<A>(request: Request, render: () => A): A {
  if (
    request.method !== "GET" ||
    !request.headers.get("accept")?.includes("text/html") ||
    new URL(request.url).pathname.startsWith("/api/")
  )
    return render()
  return documents.run({}, render)
}

export function inDocument<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const document = documents.getStore()
  return document ? Effect.provideService(effect, Document, document) : effect
}

/**
 * Define once per unparameterized read. Share only immutable, viewer-independent
 * data. Selections and authorization belong outside the shared computation.
 */
export function documentRead<A, E, R>(read: Effect.Effect<A, E, R>) {
  const entries = new WeakMap<object, Effect.Effect<A, E, R>>()
  return Effect.gen(function* () {
    const document = yield* Document
    if (!document || (yield* CurrentOperation)) return yield* read
    const existing = entries.get(document)
    if (existing) return yield* existing
    const cached = yield* Effect.cached(
      read.pipe(
        Effect.onError(() => Effect.sync(() => entries.delete(document)))
      )
    )
    entries.set(document, cached)
    return yield* cached
  })
}
