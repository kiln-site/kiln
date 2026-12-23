import { z } from "zod"

import {
  MAXIMUM_APP_FILE_LENGTH,
  appNameSchema,
  appRepositoryPathSchema,
  brickSourceSchema,
  brickVariableValuesSchema,
  databaseIdSchema,
  githubBranchNameSchema,
  githubRepositoryNameSchema,
  instanceAliasSchema,
  newDatabaseNamesShape,
  relayDatabaseNameSchema,
  relayIdSchema,
} from "@workspace/contracts"

import { appRegistryLoginIdsSchema } from "@/lib/registry-logins"
import { sourceSelections, variableName } from "@/lib/shared-values"
import { tagIds } from "@/lib/tags"

// What creating an App accepts, from a page or the CLI. Apart from
// server/apps.ts, whose stubs browsers load at startup, so they don't build
// it; see server/schedule-inputs.server.ts.

export const createAppInputSchema = z.strictObject({
  references: sourceSelections.optional(),
  sharedVariables: z
    .array(z.strictObject({ name: variableName, sourceId: z.uuid() }))
    .max(1024)
    .optional(),
  alias: instanceAliasSchema.optional(),
  // The App Brick it is installed from, and its answers.
  brick: brickSourceSchema,
  deploy: z.boolean().optional(),
  // A database to connect it to from the start, a new one or one on its
  // Relay, whose credentials go in its environment.
  database: z
    .discriminatedUnion("kind", [
      z.strictObject({
        ...newDatabaseNamesShape,
        alias: instanceAliasSchema.optional(),
        brick: brickSourceSchema,
        kind: z.literal("new"),
        variables: brickVariableValuesSchema.optional(),
        // The App's own when left out.
        name: relayDatabaseNameSchema.optional(),
      }),
      z.strictObject({ id: databaseIdSchema, kind: z.literal("existing") }),
    ])
    .optional(),
  tagIds: tagIds.optional(),
  idempotencyKey: z.uuid(),
  name: appNameSchema,
  // The saved registry logins it pulls its images with, by ID.
  registryLogins: appRegistryLoginIdsSchema.optional(),
  relayId: relayIdSchema,
  // Where the file its Brick builds is: a repository branch, or the file.
  source: z
    .discriminatedUnion("kind", [
      z.strictObject({
        autoDeploy: z.boolean().optional(),
        branch: githubBranchNameSchema.optional(),
        connectionId: z.uuid().optional(),
        kind: z.literal("repository"),
        path: appRepositoryPathSchema.optional(),
        repository: githubRepositoryNameSchema,
      }),
      z.strictObject({
        content: z.string().min(1).max(MAXIMUM_APP_FILE_LENGTH),
        kind: z.literal("file"),
      }),
    ])
    .optional(),
  variables: brickVariableValuesSchema.optional(),
})
