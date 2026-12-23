import { createServerFn } from "@tanstack/react-start"
import {
  githubBranchNameSchema,
  instanceIdSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  addSourceTrustedAccount,
  deleteConnection,
  deleteSync,
  getGitHubSourceRepositoryCountHandler,
  getGitHubSourcesHandler,
  getGitHubSyncOverviewHandler,
  getGitHubSyncRunsHandler,
  listGitHubBranchesHandler,
  listGitHubFoldersHandler,
  listGitHubRepositoriesHandler,
  removeSourceTrustedAccount,
  runSync,
  setSourceTrustMaintainers,
  saveSync,
  startGitHubConnectionHandler,
  updateConnectionApp,
} from "@/server/github-sync.server"

const connectionIdSchema = z.uuid()
const syncIdSchema = z.uuid()
const repositorySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/u,
    "Choose a repository"
  )
/** A folder path without slashes at either end; "" is the root. */
const folderSchema = z
  .string()
  .max(1024)
  .transform((path) =>
    path
      .trim()
      .split("/")
      .filter((segment) => segment && segment !== ".")
      .join("/")
  )
  .refine(
    (path) => !path.includes("\0") && !path.split("/").includes(".."),
    "Folders can't contain .."
  )

const includePatternsSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(50)
  .transform((patterns) => [...new Set(patterns)])

const startConnectionInputSchema = z.object({
  account: z.enum(["user", "organization"]),
  name: z.string().trim().min(3).max(34),
  organization: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u)
    .optional(),
})

const connectionInputSchema = z.object({ id: connectionIdSchema })
const repositoriesInputSchema = z.object({ connectionId: connectionIdSchema })
const branchesInputSchema = repositoriesInputSchema.extend({
  repository: repositorySchema,
})
const foldersInputSchema = branchesInputSchema.extend({
  branch: githubBranchNameSchema,
})

const saveSyncInputSchema = z.object({
  autoSync: z.boolean(),
  branch: githubBranchNameSchema,
  connectionId: connectionIdSchema,
  /** Omitted to create a sync. */
  id: syncIdSchema.optional(),
  includePatterns: includePatternsSchema,
  overwrite: z.boolean(),
  repository: repositorySchema,
  sourcePath: folderSchema,
  target: z.object({
    // A game server's or app's ID, or a Relay's own for its host files.
    id: instanceIdSchema,
    kind: z.enum(["app", "relay", "server"]),
    relayId: relayIdSchema,
  }),
  targetPath: folderSchema,
})

const syncInputSchema = z.object({ id: syncIdSchema })

// Parsed on the server, which looks the account up on the provider.
const addTrustedAccountInputSchema = z.object({
  account: z.string().trim().min(1, "Enter a username").max(200),
  connectionId: connectionIdSchema,
})
const trustMaintainersInputSchema = z.object({
  connectionId: connectionIdSchema,
  enabled: z.boolean(),
})
const removeTrustedAccountInputSchema = z.object({
  connectionId: connectionIdSchema,
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  provider: z.enum(["github"]),
})

export type StartGitHubConnectionInput = z.infer<
  typeof startConnectionInputSchema
>
export type GitHubBranchesInput = z.infer<typeof branchesInputSchema>
export type GitHubFoldersInput = z.infer<typeof foldersInputSchema>
export type SaveGitHubSyncInput = z.infer<typeof saveSyncInputSchema>
export type AddSourceTrustedAccountInput = z.infer<
  typeof addTrustedAccountInputSchema
>
export type RemoveSourceTrustedAccountInput = z.infer<
  typeof removeTrustedAccountInputSchema
>
export type SetSourceTrustMaintainersInput = z.infer<
  typeof trustMaintainersInputSchema
>

export const getGitHubSyncOverview = createServerFn({ method: "GET" }).handler(
  async () => getGitHubSyncOverviewHandler(await requireEligibleResourceUser())
)

export const getGitHubSyncRuns = createServerFn({ method: "GET" }).handler(() =>
  getGitHubSyncRunsHandler()
)

export const getGitHubSources = createServerFn({ method: "GET" }).handler(
  async () => getGitHubSourcesHandler(await requireEligibleResourceUser())
)

export const getGitHubSourceRepositoryCount = createServerFn({ method: "GET" })
  .validator(connectionInputSchema)
  .handler(({ data }) => getGitHubSourceRepositoryCountHandler(data))

// Returns the manifest the browser posts to GitHub to create the app.
export const startGitHubConnection = createServerFn({ method: "POST" })
  .validator(startConnectionInputSchema)
  .handler(({ data }) => startGitHubConnectionHandler(data))

export const deleteGitHubConnection = createServerFn({ method: "POST" })
  .validator(connectionInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteConnection, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const updateGitHubApp = createServerFn({ method: "POST" })
  .validator(connectionInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(updateConnectionApp, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const addGitHubSourceTrustedAccount = createServerFn({ method: "POST" })
  .validator(addTrustedAccountInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(addSourceTrustedAccount, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const removeGitHubSourceTrustedAccount = createServerFn({
  method: "POST",
})
  .validator(removeTrustedAccountInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(removeSourceTrustedAccount, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const setGitHubSourceTrustMaintainers = createServerFn({
  method: "POST",
})
  .validator(trustMaintainersInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(setSourceTrustMaintainers, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const listGitHubRepositories = createServerFn({ method: "GET" })
  .validator(repositoriesInputSchema)
  .handler(async ({ data }) =>
    listGitHubRepositoriesHandler(await requireEligibleResourceUser(), data)
  )

export const listGitHubBranches = createServerFn({ method: "GET" })
  .validator(branchesInputSchema)
  .handler(({ data }) => listGitHubBranchesHandler(data))

export const listGitHubFolders = createServerFn({ method: "GET" })
  .validator(foldersInputSchema)
  .handler(({ data }) => listGitHubFoldersHandler(data))

export const saveGitHubSync = createServerFn({ method: "POST" })
  .validator(saveSyncInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(saveSync, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const runGitHubSync = createServerFn({ method: "POST" })
  .validator(syncInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(runSync, data, {
      user: await requireEligibleResourceUser(),
    })
  )

export const deleteGitHubSync = createServerFn({ method: "POST" })
  .validator(syncInputSchema)
  .handler(async ({ data }) =>
    runOperationPromise(deleteSync, data, {
      user: await requireEligibleResourceUser(),
    })
  )
