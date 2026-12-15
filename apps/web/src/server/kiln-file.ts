import { tagIds } from "@/lib/tags"
import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  instanceAliasSchema,
  appNameSchema,
  brickNamePattern,
  databaseIdSchema,
  githubBranchNameSchema,
  githubRepositoryNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { variableName, sourceSelections } from "@/lib/shared-values"
import { z } from "zod"

import { requireEligibleResourceUser } from "@/server/auth"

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

/**
 * An App made from a repository's Kiln file, as a page or the CLI asks for
 * one: read through the person's one usable source, at the repository's
 * default branch, unless each is named.
 */
export const createKilnFileAppInputSchema = z.strictObject({
  alias: instanceAliasSchema.optional(),
  references: sourceSelections.optional(),
  autoDeploy: z.boolean().optional(),
  variables: z
    .array(z.strictObject({ name: variableName, sourceId: z.uuid() }))
    .max(128)
    .optional(),
  branch: githubBranchNameSchema.optional(),
  connectionId: z.uuid().optional(),
  /**
   * The databases the file names that are ones already on its Relay, by
   * key; the rest are made.
   */
  databases: z
    .record(z.string().regex(brickNamePattern), databaseIdSchema)
    .optional(),
  deploy: z.boolean().optional(),
  /** The App and the databases made with it are a group unless false. */
  group: z.boolean().optional(),
  tagIds: tagIds.optional(),
  idempotencyKey: z.uuid(),
  mode: z.enum(["follow", "init"]),
  name: appNameSchema,
  relayId: relayIdSchema,
  repository: githubRepositoryNameSchema,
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
