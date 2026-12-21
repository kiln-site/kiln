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

const current = new AsyncLocalStorage<AuthRead>()

// mysql2 starts a channel event before acquiring a connection or sending a
// command. The callback can run in another async context (e.g. a pool handoff).
// Match by event identity only. Never inspect SQL, parameters or results.
function observe(name: string, key: keyof AuthRead) {
  const channel = tracingChannel(name)
  const pending = new WeakMap<object, { timing: Timing; start: number }>()
  function start(event: unknown) {
    const timing = current.getStore()?.[key]
    if (timing && Predicate.isObject(event))
      pending.set(event, { timing, start: performance.now() })
  }
  function finish(event: unknown) {
    if (!Predicate.isObject(event)) return
    const read = pending.get(event)
    if (!read) return
    pending.delete(event)
    read.timing.count++
    read.timing.ms += performance.now() - read.start
  }
  return {
    subscribe() {
      channel.start.subscribe(start)
      channel.asyncStart.subscribe(finish)
    },
    unsubscribe() {
      channel.start.unsubscribe(start)
      channel.asyncStart.unsubscribe(finish)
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
