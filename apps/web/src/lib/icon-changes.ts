import type { QueryClient } from "@tanstack/react-query"
import { Effect } from "effect"

import { promiseEffect } from "@/effect/promise"
import { runBrowserEffect } from "@/lib/browser-telemetry"
import {
  iconSubjectKey,
  type IconIndex,
  type IconSubject,
  type InstanceIconSubject,
} from "@/lib/icons"
import { iconIndexQueryOptions, queryKeys } from "@/lib/query-options"

// Apply the saved image or member choice in one cache update, before the
// full index refresh. Realtime tells everyone else.
type IconChange = () => Promise<{
  readonly digest: string | null
  readonly member?: InstanceIconSubject
}>

const changeIconEffect = Effect.fn("Icons.change")(function* (
  queryClient: QueryClient,
  subject: IconSubject,
  change: IconChange
) {
  yield* Effect.annotateCurrentSpan("kiln.icon.kind", subject.kind)
  const { digest, member } = yield* promiseEffect(change)
  const { queryKey } = iconIndexQueryOptions()
  // A refetch that started before the change would put the old icon back.
  yield* promiseEffect(() => queryClient.cancelQueries({ queryKey }))
  const key = iconSubjectKey(subject)
  queryClient.setQueryData(queryKey, (index: IconIndex | undefined) => {
    if (!index) return index
    if (member && subject.kind === "group") {
      const { [key]: _previous, ...digests } = index.digests
      return {
        ...index,
        digests,
        groupMembers: { ...index.groupMembers, [subject.id]: member },
      }
    }
    if ((index.digests[key] ?? null) === digest) return index
    if (digest)
      return { ...index, digests: { ...index.digests, [key]: digest } }
    const { [key]: _previous, ...digests } = index.digests
    return { ...index, digests }
  })
  yield* Effect.annotateCurrentSpan(
    "kiln.icon.shown",
    digest !== null || !!member
  )
  // Then the whole index again, for any other change the cancel set aside.
  void queryClient.invalidateQueries({ queryKey })
  void queryClient.invalidateQueries({
    queryKey: queryKeys.icons.detail(key),
  })
})

/** Runs a change to a subject's icon and shows its result right away. */
export function changeIcon(
  queryClient: QueryClient,
  subject: IconSubject,
  change: IconChange
): Promise<void> {
  return runBrowserEffect(changeIconEffect(queryClient, subject, change))
}
