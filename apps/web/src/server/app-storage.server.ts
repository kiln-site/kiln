import { Effect, Schema } from "effect"

import { RelayUnavailableError } from "@/effect/errors"
import { promiseEffect } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  composeProjectOf,
  describeAppStorage,
  newestContainersFirst,
  runningComposeMount,
  type StorageContainer,
} from "@/lib/app-storage"
import { composeMounts } from "@/lib/compose-mounts"
import { getAppConfigHandler } from "@/server/app-access"
import {
  getAppGitHubSourceFileHandler,
  readAppGitHubSource,
} from "@/server/app-deployments.server"
import { observeApp } from "@/server/instance-reads.server"
import { appVolumesFor } from "@/server/relay-volumes.server"

// What an App mounts, read on the server as its page reads it, for the
// CLI: its settings' mounts, what its Compose file mounts, its containers
// and its volumes, described once by `describeAppStorage`.

const noContainers: ReadonlyArray<StorageContainer> = []
const noPlaces: ReadonlyArray<{ path: string; service: string }> = []

/**
 * Its Compose file's text and whether it's written in Hearth, null for an
 * App that runs none; its text is null when a repository's can't be read
 * now, and what it mounts is then unknown.
 */
const composeText = Effect.fn("Apps.storage.compose")(function* (
  user: AuthenticatedUser,
  app: { appId: string; relayId: string },
  config: { compose: string; sourceType: string }
) {
  if (config.sourceType === "compose") {
    return { editable: true, text: config.compose as string | null }
  }
  if (config.sourceType !== "github") return null
  const source = yield* promiseEffect(() => readAppGitHubSource(user, app))
  if (source?.build !== "compose") return null
  // GitHub away, or the file moved: what it mounts is unknown, not none.
  const file = yield* promiseEffect(() =>
    getAppGitHubSourceFileHandler(user, app)
  ).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("An App's Compose file couldn't be read", cause)
    ),
    Effect.orElseSucceed(() => null)
  )
  return { editable: false, text: file?.content ?? null }
})

/** What an App mounts, for someone who may read it. */
export const readAppStorage = Effect.fn("Apps.storage")(function* (
  user: AuthenticatedUser,
  app: { appId: string; relayId: string }
) {
  yield* Effect.annotateCurrentSpan({ "app.id": app.appId })
  const [{ config, environmentHidden, kilnFile }, observed, volumes] =
    yield* Effect.all(
      [
        promiseEffect(() => getAppConfigHandler(user, app)),
        observeApp(user, { id: app.appId, relayId: app.relayId }),
        // A Relay away still has the mounts its settings name.
        promiseEffect(() => appVolumesFor(user, app)).pipe(
          Effect.catchIf(Schema.is(RelayUnavailableError), () =>
            Effect.succeed(null)
          )
        ),
      ],
      { concurrency: "unbounded" }
    )
  const relayApp = observed.relayApp
  const containers =
    relayApp && "containers" in relayApp
      ? newestContainersFirst(relayApp.containers)
      : noContainers
  const compose = yield* composeText(user, app, config)
  const project = composeProjectOf(app.appId, containers)
  const mounts =
    compose?.text == null
      ? null
      : (composeMounts(compose.text, project)?.map((mount) =>
          runningComposeMount(containers, mount)
        ) ?? null)
  const storage = describeAppStorage({
    compose: compose && { editable: compose.editable, mounts },
    containers,
    deploying:
      relayApp !== null &&
      "deployment" in relayApp &&
      relayApp.deployment?.state === "running",
    held: kilnFile && { by: kilnFile.path, mounts: kilnFile.mounts },
    mounts: config.mounts,
    referencesKnown: volumes?.referencesKnown ?? false,
    runsCompose: compose !== null,
    unkept: volumes?.unkept ?? noPlaces,
    volumes: volumes?.volumes,
    withFileContents: !environmentHidden,
  })
  return {
    ...storage,
    // Whether what its Compose file mounts is known: false while a
    // repository's file can't be read, or doesn't read as Compose.
    composeKnown: compose === null || mounts !== null,
    measuring: volumes?.measuring ?? false,
    // Whether its Relay said which volumes it has: false while it's away,
    // when no volume's name, size or absence is known.
    volumesKnown: volumes !== null,
  }
})
