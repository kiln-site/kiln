import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  githubBranchNameSchema,
  githubRepositoryNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { requireEligibleResourceUser } from "@/server/auth"
import { createKilnFileAppInputSchema } from "@/server/kiln-file-inputs.server"

// The Kiln file in a repository: what it would make, and an App made from
// it.

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

const repositoryInputSchema = z.strictObject({
  branch: githubBranchNameSchema,
  connectionId: z.uuid(),
  repository: githubRepositoryNameSchema,
})

/** The Kiln file at the top of a repository's branch, or null. */
export const getRepositoryKilnFile = createServerFn({ method: "GET" })
  .validator(repositoryInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { previewKilnFile } =
      await import("@/server/kiln-file-install.server")
    return previewKilnFile(user, data)
  })

/** Creates an App from a repository's Kiln file, to initialize or follow. */
export const createKilnFileApp = createServerFn({ method: "POST" })
  .validator(createKilnFileAppInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const [{ createAppFromKilnFile }, { failureMessage }] = await Promise.all([
      import("@/server/kiln-file-install.server"),
      import("@/server/app-create.server"),
    ])
    const { groupFailure, routeFailure, sourceFailure, ...created } =
      await createAppFromKilnFile({ user }, data)
    return {
      ...created,
      groupError: failureMessage(groupFailure),
      routeError: failureMessage(routeFailure),
      sourceError: failureMessage(sourceFailure),
    }
  })

/** Has an App that deploys from a repository follow the Kiln file there. */
export const followAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { followAppKilnFile: follow } =
      await import("@/server/kiln-file-follow.server")
    // Its words, which a page shows; not the failure itself.
    const { deployFailure: _failure, ...followed } = await follow(
      { user },
      data
    )
    return followed
  })

/** Stops an App following its Kiln file: every setting is its owner's. */
export const unfollowAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { unfollowAppKilnFile: unfollow } =
      await import("@/server/kiln-file-follow.server")
    return unfollow({ user }, data)
  })
