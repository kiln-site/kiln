/** What a failure says of itself, or `fallback` when it says nothing. */
export function messageFrom(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback
}
