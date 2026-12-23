import type {
  RelayInstanceLifecycleEvent,
  RelayInstanceLifecycleState,
} from "./instance-lifecycle.js"

// Apart from the schemas, so a page that only reads a time doesn't load zod.
export function relayInstanceLifecycleEventTime(
  lifecycle: ReadonlyArray<RelayInstanceLifecycleEvent> | null | undefined,
  state: RelayInstanceLifecycleState
): string | null {
  return lifecycle?.find((event) => event.state === state)?.time ?? null
}
