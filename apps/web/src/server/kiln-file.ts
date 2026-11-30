import { createServerFn } from "@tanstack/react-start"
import {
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

/** Initializes an App from a repository's Kiln file, read once. */
export const createKilnFileApp = createServerFn({ method: "POST" })
  .validator(
    repositoryInputSchema.extend({
      autoDeploy: z.boolean(),
      idempotencyKey: z.uuid(),
      name: appNameSchema,
      relayId: relayIdSchema,
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { createAppFromKilnFile } =
      await import("@/server/kiln-file-install.server")
    return createAppFromKilnFile(user, data)
  })
