import { createServerFn } from "@tanstack/react-start"
import {
  appIdSchema,
  appNameSchema,
  brickVariableValuesSchema,
  githubRepositoryNameSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { requireEligibleResourceUser } from "@/server/auth"

// The Kiln file in a repository: what it would make, an App made from it,
// and what an App that follows one shows and asks.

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

const appInputSchema = z.strictObject({
  appId: appIdSchema,
  relayId: relayIdSchema,
})

/** The Kiln file at the top of a repository's branch, or null. */
export const getRepositoryKilnFile = createServerFn({ method: "GET" })
  .validator(repositoryInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { previewKilnFile } = await import("@/server/kiln-file.server")
    return previewKilnFile(user, data)
  })

/** Creates an App from a repository's Kiln file, once or to follow it. */
export const createKilnFileApp = createServerFn({ method: "POST" })
  .validator(
    repositoryInputSchema.extend({
      autoDeploy: z.boolean(),
      idempotencyKey: z.uuid(),
      mode: z.enum(["follow", "once"]),
      name: appNameSchema,
      relayId: relayIdSchema,
      variables: brickVariableValuesSchema.optional(),
    })
  )
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { createAppFromKilnFile } = await import("@/server/kiln-file.server")
    return createAppFromKilnFile(user, data)
  })

/** The Kiln file an App follows, with its questions and their answers. */
export const getAppKilnFile = createServerFn({ method: "GET" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { getAppKilnFile: read } = await import("@/server/kiln-file.server")
    return read(user, data)
  })

/** Answers a followed Kiln file's questions, and deploys with them. */
export const answerAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema.extend({ answers: brickVariableValuesSchema }))
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { answerAppKilnFile: answer } =
      await import("@/server/kiln-file.server")
    return answer(user, data)
  })

/** Has an App that deploys from a repository follow the Kiln file there. */
export const followAppKilnFile = createServerFn({ method: "POST" })
  .validator(appInputSchema)
  .handler(async ({ data }) => {
    const user = await requireEligibleResourceUser()
    const { followAppKilnFile: follow } =
      await import("@/server/kiln-file.server")
    return follow(user, data)
  })
