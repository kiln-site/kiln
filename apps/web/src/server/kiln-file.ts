import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  appNameSchema,
  githubRepositoryNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { requireEligibleResourceUser } from "@/server/auth"

// The Kiln file in a repository: what it would make, and an App made from
// it.

const branchSchema = z
  .string()
  .trim()
  .min(1, "Choose a branch")
  .max(255)
  .refine((branch) => !branch.includes(".."), "Invalid branch name")

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

const repositoryInputSchema = z.strictObject({
  branch: branchSchema,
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
  .validator(
    repositoryInputSchema.extend({
      autoDeploy: z.boolean(),
      idempotencyKey: z.uuid(),
      mode: z.enum(["follow", "init"]),
      name: appNameSchema,
      relayId: relayIdSchema,
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { createAppFromKilnFile } =
      await import("@/server/kiln-file-install.server")
    return createAppFromKilnFile({ user }, data)
  })

/** Has an App that deploys from a repository follow the Kiln file there. */
export const followAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { followAppKilnFile: follow } =
      await import("@/server/kiln-file-follow.server")
    return follow(user, data)
  })

/** Stops an App following its Kiln file: every setting is its owner's. */
export const unfollowAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { unfollowAppKilnFile: unfollow } =
      await import("@/server/kiln-file-follow.server")
    return unfollow(user, data)
  })
