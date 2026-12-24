// A bounded set of Relay IDs for metadata, permissions and ownership reads.
// Empty means none. MySQL may match IDs case-insensitively, so callers
// still pair each result with its exact requested ID.
export function selectRelayIds(ids: Iterable<string>) {
  const unique = new Set(ids)
  const values = [...unique]
  const predicate =
    values.length === 1 ? "= ?" : `IN (${values.map(() => "?").join(",")})`
  return {
    values,
    includes: (id: string) => unique.has(id),
    where: (column: "id" | "relay_id" | "g.relay_id" | "relay.id") =>
      values.length ? `${column} ${predicate}` : "FALSE",
  }
}

export type RelaySelection = ReturnType<typeof selectRelayIds>
