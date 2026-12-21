import { AsyncLocalStorage } from "node:async_hooks"
import { Context, Effect } from "effect"

import { CurrentOperation } from "@/operations/current"
import { ensuringPromise } from "./promise"

// A page's loaders enter the shared runtime independently. Pass the same
// document identity to each run, without making the runtime request-local.
interface DocumentScope {
  key: object | null
}
const documents = new AsyncLocalStorage<DocumentScope>()
const Document = Context.Reference<DocumentScope | null>("kiln/Document", {
  defaultValue: () => null,
})

export async function withDocumentReads<A>(
  request: Request,
  render: () => PromiseLike<A>
): Promise<A> {
  if (
    request.signal.aborted ||
    request.method !== "GET" ||
    !request.headers.get("accept")?.includes("text/html") ||
    new URL(request.url).pathname.startsWith("/api/")
  )
    return render()
  // Timers, sockets and fibers can inherit the scope long after the loaders
  // return. Drop the key for all of them when the response is ready. Reads
  // already in flight can finish; new work during streaming reads fresh data.
  const scope: DocumentScope = { key: {} }
  const close = () => {
    scope.key = null
  }
  request.signal.addEventListener("abort", close, { once: true })
  return documents.run(scope, () =>
    ensuringPromise(render, () => {
      close()
      request.signal.removeEventListener("abort", close)
    })
  )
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
    const document = (yield* Document)?.key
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
