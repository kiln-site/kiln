import { Effect } from "effect"
import { loadAppGitHubSourceEffect } from "@/effect/app-deployments"
import {
  changeAppEffect,
  loadAppOwnerIdEffect,
  type AppKilnFile,
} from "@/effect/managed-apps"
import { KilnFileError, StateConflictError } from "@/effect/errors"
import { recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { dnsKey } from "@/lib/dns-operations"
import { readRepositoryKilnFileEffect } from "@/lib/kiln-file.server"
import { exclusive } from "@/operations/lanes"
import { runOperationPromise, type PersonCaller } from "@/operations/operation"
import { authorizedAppFor, publishAppChange } from "@/server/app-access"
import { askAppDeploy } from "@/server/app-deploy-ask.server"
import { releaseKilnRoutesEffect } from "@/server/kiln-file-routes.server"
import { errorText, usable } from "@/server/kiln-file.server"
import { resourceOperation } from "@/server/resource-operation.server"

// Following a Kiln file, as an App's page has it: the file it follows,
// having an App that deploys from a repository start following the file
// there, and having it stop.

// A token that reads the App's repository, for whoever may read the App.
async function sourceToken(appId: string) {
  const source = await runAppEffect(
    "apps.github.source",
    loadAppGitHubSourceEffect(appId)
  )
  // Refusals of the App as it is now, as turning on deploy on push has them.
  if (!source?.connectionId) {
    throw new StateConflictError({
      message: "The App's GitHub source was removed; choose another",
    })
  }
  const { loadGitHubConnectionCredentialEffect } =
    await import("@/effect/github-sync")
  const { githubInstallationTokenEffect } = await import("@/effect/github-api")
  const connection = await runAppEffect(
    "github.connection.credential",
    loadGitHubConnectionCredentialEffect({ id: source.connectionId })
  )
  const installation = connection.installation
  if (!installation || installation.suspended) {
    throw new StateConflictError({
      message: "The GitHub App can't read this repository",
    })
  }
  const token = await runAppEffect(
    "github.app.installationToken",
    githubInstallationTokenEffect(
      { appId: connection.appId, privateKey: connection.privateKey },
      installation.id
    )
  )
  return { source, token }
}

interface AppInput {
  appId: string
  relayId: string
}

/**
 * Whoever may have an App follow its Kiln file: its owner, since the file
 * acts as them from then on, or an administrator.
 */
async function requireKilnFileOwner(user: AuthenticatedUser, data: AppInput) {
  if (isPlatformAdmin(user)) return
  const ownerId = await runAppEffect(
    "apps.owner",
    loadAppOwnerIdEffect(data.relayId, data.appId)
  )
  if (ownerId !== user.id) {
    throw new KilnFileError({
      message:
        "Only the person in charge of the App can have it follow its Kiln file: the file acts as them",
    })
  }
}

// Starts with nothing held: the deployment that follows reads the file and
// takes what it sets. Its owner's to turn on, since the file acts as them.
// Holds its DNS too, for a route still marked from a file it followed
// before, which is saved as its owner's, by whoever asked and however.
const followKilnFile = resourceOperation({
  kind: "app",
  id: (input: AppInput) => input.appId,
  name: "app.kilnFile.follow",
  lock: { part: "config" },
  alsoLocks: (input) => [
    exclusive(
      dnsKey({
        relayId: input.relayId,
        resourceId: input.appId,
        resourceType: "app",
      })
    ),
  ],
  doing: "Following its Kiln file",
  permission: () => "app.manage",
  run: async (user, input, subject, caller) => {
    const { app, relay } = await authorizedAppFor(user, input, "app.manage")
    await requireKilnFileOwner(user, input)
    if (app.kilnFile)
      throw new KilnFileError({
        message: "This App already follows its Kiln file",
      })
    if (app.config.sourceType !== "github") {
      throw new KilnFileError({
        message: "Only an App that deploys from a repository has one",
      })
    }
    const { source, token } = await sourceToken(input.appId)
    const read = await runAppEffect(
      "kilnFile.read",
      readRepositoryKilnFileEffect(
        token,
        source.repository,
        source.branch
      ).pipe(Effect.tap((found) => usable(found, source.repository)))
    )
    const path = read?.path ?? ""
    // Before it follows: nothing is the file's until a deployment reads it.
    await runAppEffect(
      "kilnFile.routes.release",
      releaseKilnRoutesEffect(caller, { id: input.appId, relayId: relay.id })
    )
    await runAppEffect(
      "apps.kilnFile.follow",
      changeAppEffect(
        relay.id,
        input.appId,
        ({ brick, config, kilnFile }) =>
          kilnFile
            ? Effect.fail(
                new KilnFileError({
                  message: "This App already follows its Kiln file",
                })
              )
            : Effect.succeed({
                brick,
                config,
                kilnFile: {
                  commit: "",
                  databases: {},
                  disconnect: {},
                  environment: [],
                  holds: [],
                  limits: {},
                  mounts: [],
                  path,
                  ports: [],
                  primary: false,
                } satisfies AppKilnFile,
              }),
        subject
      )
    )
    publishAppChange(relay.id, false)
    return { path }
  },
})

/**
 * Has an App that deploys from a repository follow the Kiln file there,
 * and asks for the deployment that reads it, both for whoever asks.
 */
export async function followAppKilnFile(caller: PersonCaller, data: AppInput) {
  const followed = await runOperationPromise(followKilnFile, data, caller)
  // The App follows either way, and says why it didn't deploy.
  const deployFailure = await recoverPromise(
    () =>
      runOperationPromise(
        askAppDeploy,
        { ...data, trigger: "manual" },
        caller
      ).then(() => null),
    (cause) => cause
  )
  return {
    ...followed,
    deployError: deployFailure === null ? null : errorText(deployFailure),
    deployFailure,
  }
}

// The App stays as it is, and every setting becomes its owner's to change.
// One that follows no file, by the time its lane is held, is left as it is.
const unfollowKilnFile = resourceOperation({
  kind: "app",
  id: (input: AppInput) => input.appId,
  name: "app.kilnFile.unfollow",
  lock: { part: "config" },
  doing: "Stopping following its Kiln file",
  permission: () => "app.manage",
  run: async (user, input, subject) => {
    const { app, relay } = await authorizedAppFor(user, input, "app.manage")
    if (!app.kilnFile) return { changed: false }
    await runAppEffect(
      "apps.kilnFile.unfollow",
      changeAppEffect(
        relay.id,
        input.appId,
        ({ brick, config }) =>
          Effect.succeed({ brick, config, kilnFile: null }),
        subject
      )
    )
    publishAppChange(relay.id, false)
    return { changed: true }
  },
  // One already let go of by the time its lane was held changed nothing.
  changed: ({ changed }) => changed,
})

/**
 * Stops an App following its Kiln file. It stays as it is. One that
 * follows none is told so, and nothing is changed or recorded.
 */
export async function unfollowAppKilnFile(
  caller: PersonCaller,
  data: AppInput
): Promise<{ changed: boolean }> {
  const { app } = await authorizedAppFor(caller.user, data, "app.manage")
  if (!app.kilnFile) return { changed: false }
  return runOperationPromise(unfollowKilnFile, data, caller)
}
