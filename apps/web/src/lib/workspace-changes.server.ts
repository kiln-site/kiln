import { Effect } from "effect"

import {
  workspacesOfOwnerEffect,
  type WorkspaceChange,
} from "@/effect/workspaces"
import { publishResourceAccessChange } from "@/lib/access-policy-mutations"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

/** Tells whoever runs Kiln that its workspaces changed. */
export const publishWorkspaceDirectory = () =>
  publishRealtimeChange({
    audience: { kind: "platform-admins" },
    topics: ["workspaces"],
    type: "hearth.invalidate",
  })

/** Tells open pages, and Relays, whose access and workspaces changed. */
export const publishWorkspaceChange = (change: WorkspaceChange) => {
  const { members, people, relayIds, renamed } = change
  if (members.length)
    publishRealtimeChange({
      audience: { kind: "users", userIds: [...members] },
      topics: ["workspaces"],
      type: "hearth.invalidate",
    })
  publishWorkspaceDirectory()
  // Everyone who can see one of its Relays sees what it's called, and whose.
  if (renamed?.length)
    publishRealtimeChange({
      audience: { kind: "relays", relayIds: [...renamed] },
      topics: ["workspaces"],
      type: "hearth.invalidate",
    })
  if (people.length) void publishResourceAccessChange(people, relayIds)
}

/**
 * Tells open pages about someone's own workspace after their account was made
 * or they changed their name, which it's called after until it has one.
 */
export const announceOwnWorkspaceEffect = Effect.fn("workspaces.announceOwn")(
  function* (userId: string) {
    publishWorkspaceChange(yield* workspacesOfOwnerEffect(userId))
  },
  // Their account stands either way.
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not announce someone's workspace", cause)
  )
)
