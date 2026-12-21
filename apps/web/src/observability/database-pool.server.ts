import { tracingChannel } from "node:diagnostics_channel"
import { Context, Effect, Fiber, Option, Predicate, Tracer } from "effect"

// The mysql2 acquire callback can run in the context of the connection's
// previous borrower. Capture the waiting query's span at start, by event.
const acquire = tracingChannel("mysql2:pool:connect")
const pending = new WeakMap<object, { span: Tracer.Span; start: number }>()
const waiting = Context.Reference<Tracer.Span | null>("kiln/WaitingQuery", {
  defaultValue: () => null,
})
function start(event: unknown) {
  const span = Fiber.getCurrent()?.getRef(waiting)
  if (span && Predicate.isObject(event))
    pending.set(event, { span, start: performance.now() })
}
function finish(event: unknown) {
  if (!Predicate.isObject(event)) return
  const read = pending.get(event)
  if (!read) return
  pending.delete(event)
  read.span.attribute("kiln.db.acquire_ms", performance.now() - read.start)
}

let readers = 0
const subscribe = Effect.sync(() => {
  if (++readers !== 1) return
  acquire.start.subscribe(start)
  acquire.asyncStart.subscribe(finish)
})
const unsubscribe = Effect.sync(() => {
  if (--readers !== 0) return
  acquire.start.unsubscribe(start)
  acquire.asyncStart.unsubscribe(finish)
})

/** Acquisition includes opening a connection when the pool has no idle one. */
export function timePoolAcquisition<A, E, R>(query: Effect.Effect<A, E, R>) {
  return Effect.flatMap(Effect.serviceOption(Tracer.ParentSpan), (parent) => {
    const span = Option.getOrUndefined(parent)
    if (span?._tag !== "Span" || !span.sampled) return query
    return Effect.acquireUseRelease(
      subscribe,
      () => Effect.provideService(query, waiting, span),
      () => unsubscribe
    )
  })
}
