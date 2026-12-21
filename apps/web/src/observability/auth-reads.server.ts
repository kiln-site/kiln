import { AsyncLocalStorage } from "node:async_hooks"
import { tracingChannel } from "node:diagnostics_channel"
import { Predicate } from "effect"

import { ensuringPromise } from "@/effect/promise"
import { traceAppPromise } from "@/effect/runtime"

interface Timing {
  count: number
  ms: number
}

interface AuthRead {
  acquire: Timing
  query: Timing
}

const current = new AsyncLocalStorage<AuthRead | undefined>()

// mysql2 starts a channel event before acquiring a connection or sending a
// command. The callback can run in another async context (e.g. a pool handoff).
// Match by event identity only. Never inspect SQL, parameters or results.
function observe(name: string, key: keyof AuthRead) {
  const channel = tracingChannel<AuthRead | undefined, object>(name)
  const pending = new WeakMap<object, { owner: AuthRead; start: number }>()
  function start(event: unknown) {
    const owner = current.getStore()
    if (owner && Predicate.isObject(event))
      pending.set(event, { owner, start: performance.now() })
  }
  function finish(event: object) {
    const read = pending.get(event)
    if (!read) return
    pending.delete(event)
    read.owner[key].count++
    read.owner[key].ms += performance.now() - read.start
    return read.owner
  }
  return {
    subscribe() {
      channel.start.subscribe(start)
      // A queued pool callback starts the query in the releasing caller’s
      // context. Restore the original read for the callback and its children.
      channel.asyncStart.bindStore(current, finish)
    },
    unsubscribe() {
      channel.start.unsubscribe(start)
      channel.asyncStart.unbindStore(current)
    },
  }
}

// Leave driver diagnostics off between sampled reads.
const observers = [
  observe("mysql2:pool:connect", "acquire"),
  observe("mysql2:query", "query"),
  observe("mysql2:execute", "query"),
]
let readers = 0

export function traceAuthRead<A>(name: string, read: () => Promise<A>) {
  return traceAppPromise(name, async (span) => {
    if (!span.sampled) return read()
    const timing: AuthRead = {
      acquire: { count: 0, ms: 0 },
      query: { count: 0, ms: 0 },
    }
    if (++readers === 1) for (const observer of observers) observer.subscribe()
    return ensuringPromise(
      () => current.run(timing, read),
      () => {
        if (--readers === 0)
          for (const observer of observers) observer.unsubscribe()
        for (const [phase, value] of Object.entries(timing)) {
          span.attribute(`kiln.auth.${phase}_count`, value.count)
          span.attribute(`kiln.auth.${phase}_ms`, value.ms)
        }
      }
    )
  })
}
