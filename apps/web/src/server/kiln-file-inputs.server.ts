import { z } from "zod"

import {
  appNameSchema,
  brickNamePattern,
  databaseIdSchema,
  githubBranchNameSchema,
  githubRepositoryNameSchema,
  instanceAliasSchema,
  relayIdSchema,
} from "@workspace/contracts"

import { appRegistryLoginIdsSchema } from "@/lib/registry-logins"
import { sourceSelections, variableName } from "@/lib/shared-values"
import { tagIds } from "@/lib/tags"

// Apart from server/kiln-file.ts, whose stubs browsers load at startup, so
// they don't build it; see server/schedule-inputs.server.ts.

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
  /** The saved registry logins it pulls its images with, by ID. */
  registryLogins: appRegistryLoginIdsSchema.optional(),
  relayId: relayIdSchema,
  repository: githubRepositoryNameSchema,
})
