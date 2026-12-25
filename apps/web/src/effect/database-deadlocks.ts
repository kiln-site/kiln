import { Effect, Predicate } from "effect"

// MySQL's answer to a transaction it ended to break a deadlock (1213), or
// MariaDB's to one that locked a row changed since its snapshot (1020), in the
// error or anything it wraps. Both ask for the transaction to be run again.
export function isDeadlock(error: unknown): boolean {
  for (
    let current: unknown = error, depth = 0;
    current != null && depth < 6;
    depth += 1
  ) {
    if (
      Predicate.hasProperty(current, "errno") &&
      (current.errno === 1213 || current.errno === 1020)
    ) {
      return true
    }
    if (
      Predicate.hasProperty(current, "code") &&
      (current.code === "ER_LOCK_DEADLOCK" || current.code === "ER_CHECKREAD")
    ) {
      return true
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : null
  }
  return false
}

/**
 * Runs a transaction again when the database ended it to break a deadlock.
 * Nothing it wrote was kept, so it starts over from nothing. A transaction
 * should take its locks in one order, so this is a net, not the way to
 * queue: many at once that keep colliding still run out of tries.
 */
export const retryDeadlocks = <A, E, R>(
  transaction: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.retry(transaction, { times: 3, while: isDeadlock })
