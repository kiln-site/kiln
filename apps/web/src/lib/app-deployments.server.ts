import {
  relayDeploymentLogSchema,
  relayAppSchema,
  type AppConfig,
  type RelayApp,
} from "@workspace/contracts"
import { logException } from "@workspace/telemetry"
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Fiber,
  Option,
  Result,
  Schedule,
  Schema,
} from "effect"
import { Activity } from "effect/workflow"

import {
  finishAppDeploymentEffect,
  insertAppDeploymentEffect,
  latestAppDeploymentsEffect,
  loadAppDeploymentEffect,
  loadAppGitHubSourceEffect,
  loadAutoDeployGitHubSourcesEffect,
  loadRunningAppDeploymentsEffect,
  recordRelayDeploymentEffect,
  type AppDeploymentAsk,
  type AppGitHubSource,
  type AppDeploymentRecord,
  type AppDeploymentStatus,
  type AppDeploymentTrigger,
} from "@/effect/app-deployments"
import {
  autoUpdateAt,
  currentImageUpdate,
  claimImageUpdateEffect,
  loadInstanceUpdateEffect,
} from "@/effect/instance-updates"
import { Database } from "@/effect/database"
import { DatabaseError, ExternalServiceError } from "@/effect/errors"
import {
  findGitHubBranchActorEffect,
  getGitHubCommitEffect,
  getGitHubRepositoryRoleEffect,
  getGitHubUserByIdEffect,
  githubInstallationTokenEffect,
  githubRepositoryReadTokenEffect,
} from "@/effect/github-api"
import { loadGitHubConnectionCredentialEffect } from "@/effect/github-sync"
import { loadSourceTrustPolicyEffect } from "@/effect/source-trusted-accounts"
import {
  loadAppConfigEffect,
  loadAppKilnFileEffect,
} from "@/effect/managed-apps"
import {
  publishNotificationChange,
  replaceNotificationEffect,
  settleNotificationsEffect,
} from "@/effect/notifications"
import { promiseEffect } from "@/effect/promise"
import { openAppRegistryLoginsEffect } from "@/effect/registry-logins"
import {
  findResourceDeletionEffect,
  unfinishedDeletionStatuses,
} from "@/effect/resource-deletions"
import { forkAppWorker } from "@/effect/runtime"
import { requireRelayPermission } from "@/lib/access-control"
import {
  durableOperation,
  queueDurableOperation,
  whileMySqlIsAway,
} from "@/operations/durable"
import { currentActingUser } from "@/operations/acting-user"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { loadOperation, waitingOperation } from "@/operations/records"
import { RelayCommandError, relayCommand } from "@/operations/relay-command"
import { appDeploymentLocks } from "@/lib/app-lanes"
import { appDatabaseConnectionsHandedOverEffect } from "@/lib/app-database-connections.server"
import { databasesProvisioningEffect } from "@/lib/provisioning.server"
import { polledGitHubSources } from "@/lib/github-webhooks.server"
import type { NotificationContent } from "@/lib/notifications"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import {
  relayConnected,
  relayHoldsDeployments,
  relayRpc,
} from "@/lib/relay-connection"
import {
  listPersistedRelaysEffect,
  type PersistedRelay,
} from "@/lib/relay-registry"
import { notificationAudiencesEffect } from "@/lib/resource-audience.server"
import { settleStaleServerDeploymentsEffect } from "@/lib/server-deployments.server"

// Deploys apps and records each deployment. Every ask, whatever asked,
// joins the app's one request, and one durable operation takes it up,
// holding the app's #deploy from taking it until the Relay says the
// deployment ended, so deployments of an app go one at a time in its
// lanes, each deploying the newest ask as it stands then, with a token
// made as it's sent.

const pollInterval = "1 minute"
// A wait, as for a build to end, checks this often in memory and stores a
// step a window, so a long one keeps few. A window cut off, as Hearth
// stops, checks again from its start.
const watchWindow = Duration.minutes(5)
// A running deployment is checked often at first, then less.
const followQuickly = Duration.minutes(2)
const followInterval = Duration.seconds(2)
const followIntervalLater = Duration.seconds(10)
// How long a new app may take to provision before its first deployment.
const provisionWindows = 2

export interface AppDeploymentRequest {
  /** Its Relay restarted during this deployment, which is made once more. */
  again?: boolean
  appId: string
  /** An update that is a newer revision of its Brick, already saved. */
  brick?: boolean
  /** A commit to build again; otherwise the head of the app's branch. */
  commit?: string
  /**
   * The commit a push pinned, deployed while the app still deploys from the
   * repository and branch it came from (`<repository ID>/<branch>`), and
   * who pushed it, when the push said.
   */
  pinned?: { actor?: PushActor; commitSha: string; source: string }
  /** An image digest to deploy again, as a rollback of an image update. */
  imageDigest?: string
  /** Builds every layer afresh, ignoring Docker's build cache. */
  noCache?: boolean
  relayId: string
  trigger: AppDeploymentTrigger
  /** Who asked, for the record and the Relay's audit; null for automation. */
  userId: string | null
}

/** Who pushed a commit, as its source's provider names them. */
export interface PushActor {
  id: string
  login: string
}

export function publishAppDeploymentChange(relayId: string): void {
  publishRealtimeChange({
    audience: { kind: "relays", relayIds: [relayId] },
    scope: { relayId },
    topics: ["app-deployments", "apps"],
    type: "hearth.invalidate",
  })
}

/**
 * What a deployment sends its Relay, decided when its turn comes: for a
 * GitHub app the commit asked for, or its branch's head, with what makes
 * the token that checks it out. The app's saved configuration, which holds
 * its secrets, and the token are read and made as it's sent and never kept,
 * as a workflow's steps are, in the clear. Null when there's nothing to deploy: a
 * push or poll for the commit the app last tried, so a failing commit or a
 * rollback isn't redeployed every minute; a poll while the Relay is
 * offline, which checks again once it's back; an image update no longer
 * due when its turn came.
 */
const DeployPlan = Schema.Struct({
  payload: Schema.Struct({
    appId: Schema.String,
    github: Schema.optionalKey(
      Schema.Struct({
        build: Schema.Unknown,
        commit: Schema.String,
        path: Schema.String,
        repository: Schema.String,
      })
    ),
    imageDigest: Schema.optionalKey(Schema.String),
    name: Schema.String,
    noCache: Schema.optionalKey(Schema.Boolean),
  }),
  record: Schema.Struct({
    appId: Schema.String,
    branch: Schema.NullOr(Schema.String),
    commitAuthor: Schema.NullOr(Schema.String),
    commitMessage: Schema.NullOr(Schema.String),
    commitSha: Schema.NullOr(Schema.String),
    id: Schema.String,
    imageDigest: Schema.NullOr(Schema.String),
    relayId: Schema.String,
    repository: Schema.NullOr(Schema.String),
    sourceType: Schema.String,
    startedAt: Schema.String,
    trigger: Schema.String,
    triggeredBy: Schema.NullOr(Schema.String),
  }),
  token: Schema.NullOr(
    Schema.Struct({
      connectionId: Schema.String,
      installationId: Schema.Number,
      repositoryId: Schema.Number,
    })
  ),
  /** The image an image app's plan was made for. */
  image: Schema.NullOr(Schema.String),
})
type DeployPlan = typeof DeployPlan.Type

const prepareAppDeploymentEffect = Effect.fn("Apps.deploy.prepare")(function* (
  request: AppDeploymentRequest,
  id: string,
  /**
   * What becomes of the Kiln file an App follows: applied, under the
   * `#config` and `#dns` a deployment asked of a followed App holds;
   * refused, for one asked before the App followed it, which holds too
   * little; or left be, for work that deploys the App as it is configured,
   * as a move of it does, whose routes are still its source's to hand over.
   */
  kilnFile: "apply" | "leave" | "refuse"
) {
  yield* Effect.annotateCurrentSpan({
    "app.id": request.appId,
    "app.deployment.trigger": request.trigger,
    "relay.id": request.relayId,
  })
  const relay = yield* enabledRelay(request.relayId)
  const automatic = request.trigger === "push" || request.trigger === "poll"
  const autoUpdate = request.trigger === "update" && request.userId === null
  if ((request.trigger === "poll" || autoUpdate) && !relayConnected(relay.id)) {
    return null
  }
  const app = yield* loadAppConfigEffect(request.relayId, request.appId)
  if (!app) return yield* Effect.fail(new Error("App not found"))
  // An app switched to another source keeps its repository, unused.
  if (automatic && app.config.sourceType !== "github") return null
  if (request.commit && app.config.sourceType !== "github") {
    return yield* Effect.fail(
      new Error("The app no longer deploys from GitHub")
    )
  }
  // A rollback deploys its digest or nothing: pulling the tag instead could
  // deploy the very image it rolls back from.
  if (request.imageDigest !== undefined) {
    if (app.config.sourceType !== "image") {
      return yield* Effect.fail(
        new Error("The app no longer deploys from an image")
      )
    }
  }
  // An image update deploys the digest on offer. A revision of its Brick
  // deploys the configuration the revision just made, as any deploy does.
  const imageDigest =
    request.trigger === "update" && !request.brick && !request.again
      ? yield* imageUpdateDigest(app.config, request, id)
      : request.imageDigest
  if (imageDigest === null) return null
  const github =
    app.config.sourceType === "github"
      ? yield* githubCommit(request)
      : undefined
  if (github === null) return null
  // A commit deployed again, as a rollback, holds until a new one lands.
  // One skipped before deploys once a trusted account pushes it again, and
  // one its Relay's restart cut off deploys whichever ask comes to it next.
  const head =
    github && automatic
      ? (yield* latestAppDeploymentsEffect(request.appId)).head
      : null
  if (
    github &&
    head?.commitSha === github.commit.sha &&
    (head.status !== "skipped" || github.skipped) &&
    head.status !== "unknown"
  ) {
    return null
  }
  // The Kiln file an App follows is read at the commit about to deploy,
  // and what it says is the App's before anything is sent: a push its
  // source doesn't trust changes no setting either.
  // One that can't be read or applied fails this deployment, recorded
  // against its commit below, so a poll says so once and asks no more.
  const followed =
    github && !github.skipped && app.kilnFile && kilnFile !== "leave"
      ? kilnFile === "apply"
        ? yield* followKilnFile(request, github).pipe(
            Effect.catch((cause) =>
              cause instanceof DatabaseError
                ? Effect.fail(cause)
                : Effect.succeed({ failed: errorMessage(cause) })
            )
          )
        : // Asked before it followed the file, so it holds too little to
          // apply it, and deploys nothing of a file it didn't read.
          {
            failed:
              "This App started following its Kiln file while this deployment waited. Deploy it again.",
          }
      : null
  // What it builds, and from where, is the file's to say.
  const built =
    github && followed && "changes" in followed
      ? ((yield* loadAppGitHubSourceEffect(request.appId)) ?? github.source)
      : github?.source
  const plan: DeployPlan = {
    payload: {
      appId: request.appId,
      ...(github &&
        built && {
          github: {
            build: built.build,
            commit: github.commit.sha,
            path: built.path,
            repository: github.source.repository,
          },
        }),
      ...(imageDigest && { imageDigest }),
      name: app.name,
      ...(request.noCache && { noCache: true }),
    },
    record: {
      appId: request.appId,
      branch: github?.source.branch ?? null,
      commitAuthor: github?.commit.author ?? null,
      commitMessage: github?.commit.message ?? null,
      commitSha: github?.commit.sha ?? null,
      id,
      imageDigest: imageDigest ?? null,
      relayId: relay.id,
      repository: github?.source.repository ?? null,
      sourceType: app.config.sourceType,
      startedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      trigger: request.trigger,
      triggeredBy: request.userId,
    },
    token: github?.token ?? null,
    image: app.config.sourceType === "image" ? app.config.image : null,
  }
  if (github?.skipped) {
    yield* recordSkipped(plan, github.skipped)
    return null
  }
  if (followed && "failed" in followed) {
    yield* recordUnapplied(plan, followed.failed)
    return null
  }
  return plan
})

// A deployment whose Kiln file couldn't be applied, recorded as the one it
// would have been, with its commit: nothing was sent, and the App is as it
// was. Whoever can deploy it is told, as of any that failed.
const recordUnapplied = (plan: DeployPlan, reason: string) =>
  insertAppDeploymentEffect({
    ...runningRecord(plan, null),
    error: reason,
    finishedAt: plan.record.startedAt,
    status: "failed",
  }).pipe(
    Effect.retry({ schedule: whileMySqlIsAway }),
    Effect.tap(() =>
      Effect.sync(() => publishAppDeploymentChange(plan.record.relayId))
    ),
    Effect.andThen(
      announceDeploymentEffect(runningRecord(plan, null), "failed")
    )
  )

// Makes a followed App's configuration again from the Kiln file at the
// commit it is about to deploy, under the `#config` and `#dns` this
// deployment holds. Imported here, since the file's own changes ask for
// deployments through this module.
const followKilnFile = (
  request: AppDeploymentRequest,
  github: {
    commit: { sha: string }
    readToken: string
    source: AppGitHubSource
  }
) =>
  Effect.promise(() => import("@/server/kiln-file-apply.server")).pipe(
    Effect.flatMap(({ applyFollowedKilnFile }) =>
      promiseEffect(() =>
        applyFollowedKilnFile({
          appId: request.appId,
          commit: github.commit.sha,
          relayId: request.relayId,
          repository: github.source.repository,
          token: github.readToken,
        })
      )
    )
  )

// A push its source doesn't trust, recorded by the operation's ID as the
// deployment it would have been, so the next poll of the same commit asks
// nothing and recording it again changes nothing.
const recordSkipped = (plan: DeployPlan, reason: string) =>
  insertAppDeploymentEffect({
    ...runningRecord(plan, null),
    error: reason,
    finishedAt: plan.record.startedAt,
    status: "skipped",
  }).pipe(
    Effect.retry({ schedule: whileMySqlIsAway }),
    Effect.tap(() =>
      Effect.sync(() => publishAppDeploymentChange(plan.record.relayId))
    )
  )

// The record of a planned deployment, as it runs.
const runningRecord = (
  plan: DeployPlan,
  relayDeploymentId: string | null
): AppDeploymentRecord => ({
  ...plan.record,
  error: null,
  finishedAt: null,
  relayDeploymentId,
  rolling: null,
  sourceType: plan.record.sourceType as AppDeploymentRecord["sourceType"],
  status: "running",
  trigger: plan.record.trigger as AppDeploymentTrigger,
})

// A deployment that failed before it knew what it deploys, recorded by the
// operation's ID, as the one it would have been, so recording it again
// changes nothing.
const recordRefusal = (
  id: string,
  request: AppDeploymentRequest,
  relayId: string,
  cause: unknown
) =>
  Clock.currentTimeMillis.pipe(
    Effect.map(
      (now) =>
        ({
          appId: request.appId,
          branch: null,
          commitAuthor: null,
          commitMessage: null,
          commitSha: null,
          error: cause instanceof Error ? cause.message : String(cause),
          finishedAt: new Date(now).toISOString(),
          id,
          imageDigest: null,
          relayDeploymentId: null,
          relayId,
          repository: null,
          rolling: null,
          sourceType: "github",
          startedAt: new Date(now).toISOString(),
          status: "failed",
          trigger: request.trigger,
          triggeredBy: request.userId,
        }) satisfies AppDeploymentRecord
    ),
    Effect.tap((record) =>
      insertAppDeploymentEffect(record).pipe(
        Effect.retry({ schedule: whileMySqlIsAway })
      )
    ),
    Effect.tap(() => Effect.sync(() => publishAppDeploymentChange(relayId))),
    Effect.flatMap((record) => announceDeploymentEffect(record, "failed")),
    Effect.ignore
  )

// What a deployment's notification adds up with the unread ones it replaces.
function mergedDeployments(
  unread: ReadonlyArray<NotificationContent>,
  failed: boolean
) {
  let count = 1
  let failures = failed ? 1 : 0
  for (const previous of unread) {
    if (previous.kind !== "app.deployed") continue
    count += previous.count ?? 1
    failures += previous.failures ?? (previous.status === "failed" ? 1 : 0)
  }
  return {
    ...(count > 1 && { count }),
    ...(failures > 0 && { failures }),
  }
}

/**
 * Tells everyone who can deploy the app how a deployment ended, unless they
 * started it. Each App has one such notification, which adds up deployments
 * while it's unread; the Deployments page keeps each of them. An image update
 * that deployed answers the app's update notifications: the app runs the
 * newest image now. Other deployments leave them to the check that follows,
 * since a rollback runs an older image.
 */
const announceDeploymentEffect = Effect.fnUntraced(
  function* (
    record: Pick<
      AppDeploymentRecord,
      "appId" | "id" | "imageDigest" | "relayId" | "trigger" | "triggeredBy"
    >,
    status: AppDeploymentStatus
  ) {
    if (status !== "succeeded" && status !== "failed") return
    const [app, { audience, wanted: recipients }] = yield* Effect.all([
      loadAppConfigEffect(record.relayId, record.appId),
      notificationAudiencesEffect(
        {
          relayId: record.relayId,
          resourceId: record.appId,
          resourceType: "app",
        },
        "app.manage",
        "app.deployed"
      ),
    ])
    if (!app) return
    const resource = {
      id: record.appId,
      name: app.name,
      relayId: record.relayId,
      type: "app",
    } as const
    const sameApp = (content: NotificationContent) =>
      content.kind === "app.deployed" &&
      content.resource.relayId === record.relayId &&
      content.resource.id === record.appId
    // A deployment that worked answers the one that didn't.
    const settles = (content: NotificationContent) =>
      status === "succeeded" &&
      content.kind === "app.deployed" &&
      content.status === "failed" &&
      sameApp(content)
    const notified = new Set<string>()
    for (const userId of new Set(recipients)) {
      const changed = yield* replaceNotificationEffect(
        userId,
        "app.deployed",
        (unread) => ({
          ...mergedDeployments(unread, status === "failed"),
          deploymentId: record.id,
          kind: "app.deployed",
          resource,
          status,
          update: record.trigger === "update",
        }),
        {
          actorUserId: record.triggeredBy,
          matches: sameApp,
          settles,
          sourceKey: `app.deployed:${record.id}`,
        }
      )
      if (changed) notified.add(userId)
    }
    // Who turned this off doesn't hear of it, but what they have still ended.
    const leftOut = audience.filter((userId) => !recipients.includes(userId))
    const settled = yield* settleNotificationsEffect(
      leftOut,
      "app.deployed",
      settles
    )
    publishNotificationChange([...notified, ...settled])
    // The update it deployed is installed. Other deployments are settled
    // by the check that follows them.
    if (
      status === "succeeded" &&
      record.trigger === "update" &&
      record.imageDigest !== null
    ) {
      // Imported here, since image updates deploy through this module.
      const { resolveInstanceUpdateNotificationsEffect } =
        yield* Effect.promise(() => import("@/lib/instance-updates.server"))
      yield* resolveInstanceUpdateNotificationsEffect(
        "app",
        record.relayId,
        record.appId,
        {
          installedDigest: record.imageDigest,
        }
      )
    }
  },
  // The deployment is recorded either way; its notification is best effort.
  (effect, record) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        logException(Cause.squash(cause), {
          operation: "Apps.deployment.announce",
          attributes: { "app.deployment.id": record.id },
        })
      )
    )
)

// What a GitHub app deploys: its branch's head, or the commit asked for,
// and what makes a token that reads only its repository.
const githubCommit = Effect.fnUntraced(function* (
  request: AppDeploymentRequest
) {
  const source = yield* loadAppGitHubSourceEffect(request.appId)
  // Turned off while a push or poll waited: nothing it queued deploys.
  if (
    (request.trigger === "push" || request.trigger === "poll") &&
    source &&
    !source.autoDeploy
  ) {
    return null
  }
  if (!source) {
    return yield* Effect.fail(
      new Error("Choose a GitHub repository for this app first")
    )
  }
  if (!source.connectionId) {
    return yield* Effect.fail(
      new Error("The app's GitHub source was removed; choose another")
    )
  }
  const connection = yield* loadGitHubConnectionCredentialEffect({
    id: source.connectionId,
  })
  const installation = connection.installation
  if (!installation) {
    return yield* Effect.fail(
      new Error("Install the GitHub App before deploying from it")
    )
  }
  if (installation.suspended) {
    return yield* Effect.fail(
      new Error(`The GitHub App is suspended on ${installation.accountLogin}`)
    )
  }
  const credentials = {
    appId: connection.appId,
    privateKey: connection.privateKey,
  }
  // A push's or poll's commit only while the app deploys from where it
  // came: one from a branch the app no longer deploys deploys nothing. A
  // person's ask that joined it deploys the newest.
  const pinned =
    request.pinned?.source === `${source.repositoryId}/${source.branch}`
      ? request.pinned.commitSha
      : undefined
  if (
    request.pinned &&
    pinned === undefined &&
    (request.trigger === "push" || request.trigger === "poll")
  ) {
    return null
  }
  const readToken = yield* githubInstallationTokenEffect(
    credentials,
    installation.id
  )
  const commit = yield* getGitHubCommitEffect(
    readToken,
    source.repository,
    request.commit ?? pinned ?? source.branch
  )
  // A push or poll deploys only what an account its source trusts pushed.
  const skipped =
    request.trigger === "push" || request.trigger === "poll"
      ? yield* untrustedPush(source.connectionId, {
          actor: request.pinned?.actor,
          branch: source.branch,
          repository: source.repository,
          sha: commit.sha,
          token: readToken,
        })
      : null
  return {
    commit,
    // Read with, and never kept: a plan holds only what makes another.
    readToken,
    ...(skipped && { skipped }),
    source,
    token: {
      connectionId: source.connectionId,
      installationId: installation.id,
      repositoryId: source.repositoryId,
    },
  }
})

/**
 * Why a push or poll's commit doesn't deploy: its source trusts some
 * accounts, and whoever pushed it isn't one, or GitHub couldn't say who did.
 * Null while the source trusts no one, which deploys anyone's push. A
 * webhook names the pusher; a poll asks GitHub who made the commit its
 * branch's head.
 */
const untrustedPush = Effect.fnUntraced(function* (
  connectionId: string,
  push: {
    actor: PushActor | undefined
    branch: string
    repository: string
    sha: string
    token: string
  }
) {
  const policy = yield* loadSourceTrustPolicyEffect(connectionId)
  if (policy.accounts.length === 0 && !policy.trustMaintainers) return null
  // GitHub's activity can trail the branch by a moment, so a poll asks a
  // few times before it gives up on knowing who pushed.
  const actor =
    push.actor ??
    Option.getOrNull(
      yield* findGitHubBranchActorEffect(
        push.token,
        push.repository,
        push.branch,
        push.sha
      ).pipe(
        Effect.repeat({
          schedule: Schedule.spaced(activityRetryInterval),
          times: activityRetries,
          until: Option.isSome,
        })
      )
    ) ??
    null
  if (actor === null) {
    return "GitHub didn't say who pushed this commit, so it wasn't deployed"
  }
  const id = String(actor.id)
  if (
    policy.accounts.some(
      (account) => account.provider === "github" && account.id === id
    )
  ) {
    return null
  }
  // Asked by the login the account has now, which a rename since the push
  // changed, and counted only for that account.
  if (policy.trustMaintainers) {
    const current = yield* getGitHubUserByIdEffect(push.token, id)
    const member = yield* getGitHubRepositoryRoleEffect(
      push.token,
      push.repository,
      current.login
    )
    if (String(member.userId) === id && maintainerRoles.has(member.role)) {
      return null
    }
  }
  return `Pushed by ${actor.login}, who isn't trusted on this source`
})

// How often, and how many more times, a poll asks GitHub who pushed a
// commit its activity doesn't list yet.
const activityRetryInterval = Duration.seconds(5)
const activityRetries = 5

// The repository roles "Always Trust Maintainers" trusts.
const maintainerRoles = new Set(["admin", "maintain"])

// A token that checks out only the app's repository, made as it's sent.
const checkoutToken = Effect.fnUntraced(function* (
  token: NonNullable<DeployPlan["token"]>
) {
  const connection = yield* loadGitHubConnectionCredentialEffect({
    id: token.connectionId,
  })
  return yield* githubRepositoryReadTokenEffect(
    { appId: connection.appId, privateKey: connection.privateKey },
    token.installationId,
    token.repositoryId
  ).pipe(
    // Taken out of the installation, or moved to another account, since
    // its source was saved; or saved before a source was checked for it.
    Effect.mapError((cause) =>
      cause.refusal === "not_included"
        ? ExternalServiceError.make({
            message:
              "Its GitHub source doesn't include its repository. Add the repository to the source's GitHub App on GitHub, or choose another source.",
            refusal: "not_included",
            service: "GitHub",
          })
        : cause
    )
  )
})

/**
 * The digest an image update deploys: the one Kiln last found the app's
 * tag naming. Kiln's own update checks again when its turn comes, so one
 * turned off or skipped while it waited doesn't deploy, nor does a digest
 * an update already tried, however it went.
 */
const imageUpdateDigest = Effect.fnUntraced(function* (
  config: AppConfig,
  request: AppDeploymentRequest,
  deploymentId: string
) {
  // What a check found counts only while it still describes the App.
  const [recorded, { latest }] = yield* Effect.all([
    loadInstanceUpdateEffect(request.appId),
    latestAppDeploymentsEffect(request.appId),
  ])
  const update =
    config.sourceType === "image"
      ? currentImageUpdate(recorded, config.image, latest?.startedAt ?? null)
      : null
  const digest = update?.state === "available" ? update.latestDigest : null
  if (request.userId !== null) {
    if (digest === null) {
      return yield* Effect.fail(new Error("There's no update to deploy"))
    }
    // Someone asked: it deploys whatever came of it before, and an
    // automatic update won't try it again.
    yield* claimImageUpdateEffect(request.appId, digest, deploymentId)
    return digest
  }
  const due = update && autoUpdateAt(update)
  if (
    digest === null ||
    due === null ||
    due === undefined ||
    due > (yield* Clock.currentTimeMillis)
  ) {
    return null
  }
  // Claimed before the Relay hears of it, so no failure after can deploy
  // it twice.
  return (yield* claimImageUpdateEffect(request.appId, digest, deploymentId))
    ? digest
    : null
})

const enabledRelay = Effect.fnUntraced(function* (relayId: string) {
  const relays = yield* listPersistedRelaysEffect()
  const relay = relays.find((item) => item.id === relayId && item.enabled)
  if (!relay) {
    return yield* Effect.fail(new Error("The Relay is no longer available"))
  }
  return relay
})

// A deployment can change the volumes its App uses, and its ending marked
// the schedules that back the App up as owed (`finishAppDeploymentEffect`).
// They are sent now, not at the next sweep: until they are, a schedule
// backs up the volumes the App had.
const sendOwedSchedules = Effect.promise(
  () => import("@/server/schedule-deployment.server")
).pipe(Effect.map(({ deliverPendingSchedules }) => deliverPendingSchedules()))

/**
 * Whether a recorded deployment ended on its Relay, recording how if so.
 * One the Relay no longer knows, because it restarted or moved on, ends as
 * unknown.
 */
const checkAppDeploymentEffect = Effect.fn("Apps.deployment.check")(function* (
  record: AppDeploymentRecord
) {
  const relays = yield* listPersistedRelaysEffect()
  const relay = relays.find((item) => item.id === record.relayId)
  // A paused or offline Relay finishes its deployments when it's back.
  if (!relay?.enabled || !relayConnected(relay.id)) {
    return false
  }
  const app = yield* readRelayApp(relay, record.appId)
  const deployment = app?.deployment ?? null
  if (deployment?.id === record.relayDeploymentId) {
    if (deployment.state === "running") return false
    const finished = yield* finishAppDeploymentEffect(record.id, {
      error: deployment.error,
      finishedAt: deployment.finishedAt ?? new Date().toISOString(),
      rolling: deployment.rolling,
      status: deployment.state,
    })
    if (finished) {
      publishAppDeploymentChange(record.relayId)
      yield* sendOwedSchedules
      yield* announceDeploymentEffect(record, deployment.state)
    }
    return true
  }
  // The Relay moved on to another deployment; its log of this one says
  // how it ended.
  const kept =
    app && record.relayDeploymentId
      ? yield* readRelayDeployment(
          relay,
          record.appId,
          record.relayDeploymentId
        )
      : null
  if (kept && kept.state !== "running") {
    const finished = yield* finishAppDeploymentEffect(record.id, {
      error: kept.error,
      finishedAt: kept.finishedAt ?? new Date().toISOString(),
      rolling: kept.rolling,
      status: kept.state,
    })
    if (finished) {
      publishAppDeploymentChange(record.relayId)
      yield* sendOwedSchedules
      yield* announceDeploymentEffect(record, kept.state)
    }
    return true
  }
  const finished = yield* finishAppDeploymentEffect(record.id, {
    error: app
      ? "Its Relay restarted before this deployment finished"
      : "The app is no longer on its Relay",
    finishedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
    rolling: null,
    status: app ? "unknown" : "failed",
  })
  if (finished) {
    publishAppDeploymentChange(record.relayId)
    yield* sendOwedSchedules
  }
  return true
})

const readRelayDeployment = Effect.fnUntraced(function* (
  relay: PersistedRelay,
  appId: string,
  deploymentId: string
) {
  const response = yield* Effect.tryPromise({
    try: () =>
      relayRpc(
        relay,
        "instance.deployment.read",
        { deploymentId, id: appId, kind: "app" },
        15_000
      ),
    catch: (cause) =>
      ExternalServiceError.make({
        cause,
        message: "Could not read the deployment from its Relay",
        service: "Relay",
      }),
  })
  const parsed = relayDeploymentLogSchema.safeParse(response)
  return parsed.success ? (parsed.data?.deployment ?? null) : null
})

const readRelayApp = Effect.fnUntraced(function* (
  relay: PersistedRelay,
  appId: string
) {
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      relayRpc(
        relay,
        "app.list",
        { requests: [{ id: appId, view: "detail" }] },
        10_000,
        undefined,
        signal
      ),
    catch: (cause) =>
      ExternalServiceError.make({
        cause,
        message: "Could not read the app from its Relay",
        service: "Relay",
      }),
  })
  const item = Array.isArray(response)
    ? (response as Array<{ app?: unknown; id?: unknown; view?: unknown }>).find(
        (entry) => entry.id === appId && entry.view === "detail"
      )
    : undefined
  if (!item?.app) return null
  const parsed = relayAppSchema.safeParse(item.app)
  return parsed.success ? parsed.data : null
})

declare global {
  var kilnAppDeploymentPollFailures: Map<string, string> | undefined
  var kilnAppDeploymentPoller: Fiber.Fiber<void> | undefined
}

// Each polled app's last failure, reported once.
const pollFailures = (globalThis.kilnAppDeploymentPollFailures ??= new Map())

const Pin = Schema.Struct({ source: Schema.String, value: Schema.String })
// A push's commit also names who pushed it, when the push said.
const CommitPin = Schema.Struct({
  actor: Schema.optionalKey(
    Schema.Struct({ id: Schema.String, login: Schema.String })
  ),
  source: Schema.String,
  value: Schema.String,
})

// What's asked of an app: the newest ask's, once several join.
const DeployInput = Schema.Struct({
  appId: Schema.String,
  relayId: Schema.String,
  trigger: Schema.Literals(["manual", "poll", "push", "redeploy", "update"]),
  /**
   * The commit a push or poll found, and where from, `<repository
   * ID>/<branch>`, or a redeploy's, and the repository it was of. Without
   * one, a GitHub app deploys its branch's newest.
   */
  commit: Schema.optionalKey(CommitPin),
  /** A redeploy's digest, and the image it was of. */
  image: Schema.optionalKey(Pin),
  /**
   * Who asked, while a person's ask waits: it builds even what's already
   * live, and deploys an update whatever its wait.
   */
  requestedBy: Schema.NullOr(Schema.String),
  /**
   * How its Relay is told they asked (`relaySubject`), when not as the
   * person alone: through a CLI credential. One queued before this was
   * kept has none, and is told as its person's.
   */
  requestedAs: Schema.optionalKey(Schema.String),
  /** A new app's first deploy, once its Relay has provisioned it. */
  awaitProvisioning: Schema.optionalKey(Schema.Boolean),
  /**
   * An update that is a newer revision of its Brick, already written into
   * its configuration, not a newer image for the configuration it has.
   */
  brick: Schema.optionalKey(Schema.Boolean),
  /** Builds without the cache, whatever joins it: it's how, not what. */
  noCache: Schema.optionalKey(Schema.Boolean),
  /**
   * The same ask, made once more because its Relay restarted during the
   * deployment. An image update's names the digest it was deploying.
   */
  again: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether the App followed its Kiln file when this was asked, which
   * decides what the deployment holds: the file is applied under its
   * `#config` and `#dns`.
   */
  follows: Schema.optionalKey(Schema.Boolean),
})
type DeployInput = typeof DeployInput.Type

// Who asked, and how its Relay is told so, kept together.
const requester = (
  input: Pick<DeployInput, "requestedAs" | "requestedBy">
): Pick<DeployInput, "requestedAs" | "requestedBy"> => ({
  requestedBy: input.requestedBy,
  ...(input.requestedBy &&
    input.requestedAs && { requestedAs: input.requestedAs }),
})

/**
 * Deploys what's asked of an app when its turn comes, holding its #deploy
 * from then until its Relay says the deployment ended, so the next waits
 * its turn behind it. Every ask, whatever made it, queues one under the
 * app, and what's asked while one waits joins it: the newest ask's trigger
 * and target win, a deployment made again changing nothing and a poll only
 * keeping an older push from being what deploys, and a person's ask stays
 * theirs.
 * The token that checks out a GitHub app's commit is made as it's sent,
 * and a reply lost to a restart is read back rather than sent again: the
 * Relay's current deployment of the app is this one, since only this
 * holds it.
 */
export const deployAppKind = "app.deploy"

// A poll that finds another commit than the push or poll waiting can't tell
// which is newer, so what waits deploys its branch's newest when its turn
// comes: keeping its own would leave a push GitHub never delivered missed.
// That may be its first try, whatever the one waiting was.
const joinedByPoll = (waiting: DeployInput, asked: DeployInput) => {
  const { again: _again, commit, ...rest } = waiting
  return (waiting.trigger === "push" || waiting.trigger === "poll") &&
    commit?.value !== asked.commit?.value
    ? rest
    : waiting
}

export const deployAppOperation = durableOperation({
  join: (waiting, asked): DeployInput =>
    asked.again
      ? waiting
      : asked.trigger === "poll"
        ? joinedByPoll(waiting, asked)
        : {
            appId: asked.appId,
            relayId: asked.relayId,
            trigger: asked.trigger,
            ...(asked.commit && { commit: asked.commit }),
            ...(asked.image && { image: asked.image }),
            // A person's ask stays theirs, with how they asked.
            ...requester(asked.requestedBy ? asked : waiting),
            ...((waiting.awaitProvisioning || asked.awaitProvisioning) && {
              awaitProvisioning: true,
            }),
            // A revision of its Brick is in its configuration by the time
            // it's asked for, and stays to deploy whatever joins: an update
            // that ends up the newest ask deploys that configuration, pulling
            // its image as it stands, not the image offered for the one before.
            ...((waiting.brick || asked.brick) && { brick: true }),
            ...((waiting.noCache || asked.noCache) && { noCache: true }),
            // What joins holds what the one waiting does.
            ...(waiting.follows && { follows: true }),
          },
  // What's asked holds what the deployment waiting does, whether or not
  // the App follows its Kiln file by now.
  asWaiting: (waiting, { follows: _asked, ...asked }): DeployInput => ({
    ...asked,
    ...(waiting.follows && { follows: true }),
  }),
  doing: () => "Deploying this App",
  input: DeployInput,
  kind: deployAppKind,
  locks: (input) =>
    appDeploymentLocks(input.relayId, input.appId, input.follows === true),
  // Starts once its Relay is there to deploy it and not about to restart,
  // has the databases it keeps for the app (handed over as its own
  // operation, started here if it's not), runs no deployment from before
  // deployments queued, which nothing holds: the minute sweep settles that,
  // and has no database of the app still provisioning, whose network its
  // containers couldn't join. Until then it waits, holding nothing, so
  // what's asked meanwhile joins it, it can be cancelled, and a deletion of
  // the app isn't kept waiting.
  // One whose Relay is gone starts, to find nothing to deploy.
  ready: (input) =>
    Effect.gen(function* () {
      const relays = yield* listPersistedRelaysEffect()
      const relay = relays.find((item) => item.id === input.relayId)
      if (relay === undefined) return true
      if (
        !relay.enabled ||
        !relayConnected(relay.id) ||
        relayHoldsDeployments(relay.id)
      ) {
        return false
      }
      if (!(yield* appDatabaseConnectionsHandedOverEffect(relay))) return false
      const { latest } = yield* latestAppDeploymentsEffect(input.appId)
      if (latest?.status === "running") return false
      const app = yield* readRelayApp(relay, input.appId)
      return app === null || !(yield* awaitsDatabase(relay, app))
    }).pipe(Effect.catch(() => Effect.succeed(false))),
  // A failure ends it failed, so what it was for is asked again.
  run: (input, operation) =>
    deploySteps(input, operation.id).pipe(
      Effect.tapCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logException(Cause.squash(cause), {
              operation: "Apps.deploy",
              attributes: { "app.id": input.appId, "relay.id": input.relayId },
            })
      ),
      Effect.orDie
    ),
  version: 1,
})

const deploySteps = (input: DeployInput, id: string) =>
  Effect.gen(function* () {
    // A new app that never finished provisioning still takes its ask, so
    // none waits on it: refused, or nothing for one that's gone.
    let unready: "gone" | "waiting" | null = null
    if (input.awaitProvisioning) {
      for (let window = 0; ; window++) {
        const state = yield* Activity.make({
          name: `ready/${window}`,
          success: Schema.Literals(["ready", "waiting", "gone"]),
          execute: watchFor(
            provisioningState(input),
            (state) => state !== "waiting",
            () => followInterval
          ),
        })
        if (state === "ready") break
        if (state === "gone" || window + 1 >= provisionWindows) {
          unready = state
          break
        }
      }
    }
    const plan = yield* Activity.make({
      name: "plan",
      success: Schema.NullOr(DeployPlan),
      execute: takeTurn(input, id, unready),
    })
    if (plan) yield* deployPlanned(input, plan)
  })

/**
 * Checks `check` every `every` until `done` says so, for up to a window,
 * returning what it last found.
 */
const watchFor = <A, E, R>(
  check: Effect.Effect<A, E, R>,
  done: (found: A) => boolean,
  every: () => Duration.Duration
) =>
  Effect.gen(function* () {
    const until =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(watchWindow)
    while (true) {
      const found = yield* check
      if (done(found) || (yield* Clock.currentTimeMillis) >= until) {
        return found
      }
      yield* Effect.sleep(every())
    }
  })

// Whether a new app is ready to deploy: provisioned, still provisioning,
// or gone or failed, when there's nothing to deploy.
const provisioningState = (input: DeployInput) =>
  Effect.gen(function* () {
    const relay = yield* enabledRelay(input.relayId)
    const app = yield* readRelayApp(relay, input.appId)
    if (app === null || app.provisioning?.phase === "failed") {
      return "gone" as const
    }
    return app.provisioning || (yield* awaitsDatabase(relay, app))
      ? ("waiting" as const)
      : ("ready" as const)
  }).pipe(Effect.catch(() => Effect.succeed("waiting" as const)))

// Whether a database the app is connected to is still being created. One
// whose provisioning failed won't get a network, so nothing waits for it.
const awaitsDatabase = (relay: PersistedRelay, app: RelayApp) =>
  databasesProvisioningEffect(relay, app.savedDatabaseIds).pipe(
    Effect.map(({ waiting }) => waiting.length > 0)
  )

// Takes what the app's request asks and decides what that deploys, as one
// step: nothing for an app being deleted, which settles what was asked, so
// an ask after a deletion that failed or was kept starts afresh. Once it's
// taken, MySQL going away is waited out, and any other failure is recorded
// as a deployment, for whoever looks, so no ask taken is lost unseen; a
// poll's, every minute, is only logged.
const takeTurn = (
  input: DeployInput,
  id: string,
  unready: "gone" | "waiting" | null,
  /** What becomes of the Kiln file it follows (`prepareAppDeploymentEffect`). */
  kilnFile: "apply" | "leave" | "refuse" = input.follows ? "apply" : "refuse"
) =>
  Effect.gen(function* () {
    // Its step run again, after it refused what was asked: refused still.
    const recorded = yield* loadAppDeploymentEffect(id).pipe(
      Effect.retry({ schedule: whileMySqlIsAway })
    )
    if (recorded) return null
    const asked: AppDeploymentRequest = {
      appId: input.appId,
      relayId: input.relayId,
      trigger:
        input.trigger === "push" || input.trigger === "poll"
          ? input.requestedBy
            ? "manual"
            : input.trigger
          : input.trigger,
      userId: input.requestedBy,
    }
    let request = asked
    return yield* Effect.gen(function* () {
      const deletion = yield* findResourceDeletionEffect(
        input.relayId,
        "app",
        input.appId
      )
      if (
        unready === "gone" ||
        (deletion &&
          unfinishedDeletionStatuses.some(
            (status) => status === deletion.status
          ))
      ) {
        return null
      }
      if (unready === "waiting") {
        return yield* Effect.fail(
          new Error("The app was still being set up; deploy it once it's ready")
        )
      }
      const decided = yield* askedDeployment(input)
      if (!decided) return null
      request = decided.request
      if (decided.refused) return yield* Effect.fail(decided.refused)
      const plan = yield* prepareAppDeploymentEffect(request, id, kilnFile)
      if (plan && request.trigger === "poll") {
        pollFailures.delete(`${input.relayId}:${input.appId}`)
      }
      return plan
    }).pipe(
      Effect.retry({
        schedule: whileMySqlIsAway,
        while: (cause) => cause instanceof DatabaseError,
      }),
      Effect.catchCause((cause) => {
        const failure = Cause.squash(cause)
        if (request.trigger !== "poll") {
          return recordRefusal(id, request, input.relayId, failure).pipe(
            Effect.as(null)
          )
        }
        const key = `${input.relayId}:${input.appId}`
        const message = errorMessage(failure)
        if (pollFailures.get(key) === message) return Effect.succeed(null)
        pollFailures.set(key, message)
        return logException(failure, {
          operation: "Apps.deploy.poll",
          attributes: { "app.id": input.appId, "relay.id": input.relayId },
        }).pipe(Effect.as(null))
      })
    )
  }).pipe(Effect.orDie)

/**
 * What's asked deploys. A person's builds even what's already live, and
 * deploys an update whatever its wait, while they may still manage the
 * app: one who no longer may is refused, though a push or poll that joined
 * their ask deploys as Kiln's own. A redeploy deploys its commit or digest
 * only while the app still deploys from what it came from. Nothing for an
 * app that no longer deploys from what Kiln asked of it.
 */
const askedDeployment = (input: DeployInput) =>
  Effect.gen(function* () {
    const app = yield* loadAppConfigEffect(input.relayId, input.appId)
    if (!app) return null
    const sourceType = app.config.sourceType
    const allowed =
      input.requestedBy !== null && (yield* mayDeploy(input, input.requestedBy))
    const automatic = input.trigger === "push" || input.trigger === "poll"
    // One who may no longer is refused, as who asked; a push or poll that
    // joined their ask is Kiln's own.
    const userId = allowed || !automatic ? input.requestedBy : null
    const base = {
      ...(input.again && { again: true }),
      appId: input.appId,
      ...(input.noCache && { noCache: true }),
      relayId: input.relayId,
      userId,
    }
    const request: AppDeploymentRequest = automatic
      ? {
          ...base,
          ...(input.commit && {
            pinned: {
              ...(input.commit.actor && { actor: input.commit.actor }),
              commitSha: input.commit.value,
              source: input.commit.source,
            },
          }),
          // Built even if live, for the person who asked.
          trigger: userId ? "manual" : input.trigger,
        }
      : input.trigger === "redeploy"
        ? {
            ...base,
            ...(input.commit && { commit: input.commit.value }),
            ...(input.image && { imageDigest: input.image.value }),
            trigger: "redeploy",
          }
        : {
            ...base,
            ...(input.brick && { brick: true }),
            // An update made again deploys the digest it had claimed.
            ...(input.image && { imageDigest: input.image.value }),
            trigger: input.trigger,
          }
    // Kiln's own asks of an app that deploys from elsewhere now.
    if (userId === null && automatic && sourceType !== "github") return null
    // An image update, of one that no longer deploys an image. A revision
    // of its Brick deploys whatever the revision made.
    if (
      userId === null &&
      input.trigger === "update" &&
      !input.brick &&
      sourceType !== "image"
    ) {
      return null
    }
    const refused =
      userId !== null && !allowed
        ? new Error(
            "Whoever asked for this deployment may no longer deploy the app"
          )
        : input.trigger === "redeploy" || input.image
          ? yield* redeployGone(input, app.config)
          : undefined
    return { refused, request }
  })

// Whether whoever asked may still deploy the app, as their account stands.
const mayDeploy = (input: DeployInput, userId: string) =>
  (userId === developmentBypassUserId
    ? Effect.void
    : currentActingUser(userId, {
        email: "",
        emailVerified: false,
        id: userId,
        isDevelopmentBypass: false,
        name: "",
        role: "user",
        twoFactorEnabled: false,
      }).pipe(
        Effect.flatMap((user) =>
          promiseEffect(() =>
            requireRelayPermission({
              appId: input.appId,
              permission: "instance.deploy",
              relayId: input.relayId,
              user,
            })
          )
        )
      )
  ).pipe(
    Effect.as(true),
    // MySQL going away isn't a refusal; the turn waits it out.
    Effect.catch((cause) =>
      cause instanceof DatabaseError
        ? Effect.fail(cause)
        : Effect.succeed(false)
    )
  )

// Why a redeploy no longer applies: the app deploys from another
// repository or image than the deployment it redeploys.
const redeployGone = (input: DeployInput, config: AppConfig) =>
  Effect.gen(function* () {
    if (input.image) {
      return config.sourceType === "image" &&
        config.image === input.image.source
        ? undefined
        : new Error("The app deploys another image now; redeploy one of it")
    }
    if (!input.commit) return undefined
    // Its source names the repository of the deployment it redeploys.
    const source = yield* loadAppGitHubSourceEffect(input.appId)
    return config.sourceType === "github" &&
      source !== null &&
      source.repository === input.commit.source
      ? undefined
      : new Error(
          "The app deploys from another repository now; redeploy one of its commits"
        )
  })

// Records the deployment, sends it, and follows it until its Relay says it
// ended, every step stored so a restart carries on where it was.
const deployPlanned = (input: DeployInput, plan: DeployPlan) =>
  Effect.gen(function* () {
    const record = yield* sendPlanned(input, plan, (step) => step)
    if (!record) return
    const started = Date.parse(record.startedAt)
    for (let window = 0; ; window++) {
      const ended = yield* Activity.make({
        name: `follow/${window}`,
        success: Schema.Boolean,
        // An unreachable Relay is asked again next time.
        execute: watchFor(
          checkAppDeploymentEffect(record).pipe(
            Effect.catch(() => Effect.succeed(false))
          ),
          (ended) => ended,
          () =>
            Date.now() - started < Duration.toMillis(followQuickly)
              ? followInterval
              : followIntervalLater
        ),
      })
      if (ended) break
    }
    yield* Activity.make({
      name: "again",
      execute: deployAgain(input, plan),
    })
    yield* afterDeployment(record, (step) => step)
  })

// Names the commit a GitHub app's deployment was of, since its branch may
// have a newer one by now that nobody asked for: a push's or poll's as they
// name theirs, anyone else's as a redeploy of it.
const sameCommit = (
  input: DeployInput,
  { record, token }: DeployPlan
): Pick<DeployInput, "commit"> & Partial<Pick<DeployInput, "trigger">> => {
  if (!token || !record.commitSha || !record.repository) return {}
  if (
    input.requestedBy === null &&
    (input.trigger === "push" || input.trigger === "poll")
  ) {
    return {
      commit: {
        ...(input.commit?.value === record.commitSha &&
          input.commit.actor && { actor: input.commit.actor }),
        source: `${token.repositoryId}/${record.branch}`,
        value: record.commitSha,
      },
    }
  }
  return {
    commit: { source: record.repository, value: record.commitSha },
    trigger: "redeploy",
  }
}

/**
 * Queues a deployment its Relay's restart cut off to be made again, behind
 * this one, unless something newer waits already. Only once: one that takes
 * its Relay down each time would otherwise never stop.
 */
const deployAgain = (
  input: DeployInput,
  plan: DeployPlan
): Effect.Effect<void, never, Database> =>
  Effect.gen(function* () {
    if (input.again) return
    const ended = yield* loadAppDeploymentEffect(plan.record.id)
    if (ended?.status !== "unknown") return
    const { follows: _follows, ...asked } = input
    yield* queueDeployment({
      ...asked,
      ...sameCommit(input, plan),
      // What an update deploys is claimed by the first try, so it's named.
      ...(input.trigger === "update" &&
        plan.image !== null &&
        plan.record.imageDigest !== null && {
          image: { source: plan.image, value: plan.record.imageDigest },
        }),
      again: true,
    })
  }).pipe(Effect.retry({ schedule: whileMySqlIsAway }), Effect.orDie)

/**
 * Deploys an App as part of durable work that holds it whole, as a move of
 * it does: as the steps of that work, since a deployment of its own would
 * wait behind what it holds. It's sent, and followed with
 * `heldAppDeploymentEffect`. Asked again under its ID, it's sent once.
 */
export const deployHeldApp = (
  ask: {
    readonly appId: string
    /** The commit to build, and the repository it was of. */
    readonly commit?: { readonly sha: string; readonly source: string }
    readonly id: string
    /** The digest to run, and the image it was of. */
    readonly image?: { readonly digest: string; readonly source: string }
    readonly relayId: string
    readonly userId: string
  },
  named: (step: string) => string
) =>
  Effect.gen(function* () {
    const input: DeployInput = {
      appId: ask.appId,
      relayId: ask.relayId,
      requestedBy: ask.userId,
      ...(ask.commit && {
        commit: { source: ask.commit.source, value: ask.commit.sha },
      }),
      ...(ask.image && {
        image: { source: ask.image.source, value: ask.image.digest },
      }),
      trigger: ask.commit || ask.image ? "redeploy" : "manual",
    }
    const plan = yield* Activity.make({
      name: named("plan"),
      success: Schema.NullOr(DeployPlan),
      execute: takeTurn(input, ask.id, null, "leave"),
    })
    if (plan) yield* sendPlanned(input, plan, named)
  })

/** How a deployment made with `deployHeldApp` stands, as its Relay says. */
export const heldAppDeploymentEffect = Effect.fn("Apps.deployment.held")(
  function* (id: string) {
    const record = yield* loadAppDeploymentEffect(id)
    if (!record || record.status !== "running") return record
    // An unreachable Relay is asked again next time.
    yield* checkAppDeploymentEffect(record).pipe(Effect.ignore)
    return yield* loadAppDeploymentEffect(id)
  }
)

/** What follows any deployment, once one made with `deployHeldApp` ends. */
export const afterHeldAppDeployment = (
  id: string,
  named: (step: string) => string
) =>
  Effect.gen(function* () {
    const record = yield* loadAppDeploymentEffect(id).pipe(Effect.orDie)
    if (record) yield* afterDeployment(record, named)
  })

// How its Relay is told who asked for a planned deployment: whoever the
// plan decided it is recorded as, which is no one for a push, a poll or an
// update of Kiln's own, and for one whose person may no longer deploy.
const askedAs = (input: DeployInput, plan: DeployPlan) =>
  plan.record.triggeredBy === null
    ? undefined
    : plan.record.triggeredBy === input.requestedBy
      ? (input.requestedAs ?? plan.record.triggeredBy)
      : plan.record.triggeredBy

// Records a planned deployment and sends it, as steps, answering with its
// record once its Relay has taken it.
const sendPlanned = (
  input: DeployInput,
  plan: DeployPlan,
  named: (step: string) => string
) =>
  Effect.gen(function* () {
    yield* Activity.make({
      name: named("record"),
      execute: insertAppDeploymentEffect(runningRecord(plan, null)).pipe(
        Effect.retry({ schedule: whileMySqlIsAway }),
        Effect.tap(() =>
          Effect.sync(() => publishAppDeploymentChange(input.relayId))
        ),
        Effect.orDie
      ),
    })
    const sent = yield* relayCommand({
      name: named("send"),
      operation: "instance.deploy",
      payload: deployRequest(plan.payload),
      recover: currentDeployment(input),
      relayId: input.relayId,
      sendPayload: asSent(plan).pipe(Effect.map(deployRequest)),
      subject: Effect.succeed(askedAs(input, plan)),
      timeoutMs: 30_000,
    }).pipe(Effect.result)
    if (Result.isFailure(sent)) {
      yield* Activity.make({
        name: named("refused"),
        execute: finishPlanned(plan, {
          error: sent.failure.message,
          status: "failed",
        }),
      })
      return null
    }
    const relayDeploymentId = yield* Activity.make({
      name: named("accepted"),
      success: Schema.NullOr(Schema.String),
      execute: Effect.gen(function* () {
        const parsed = relayAppSchema.safeParse(sent.success)
        const deploymentId = parsed.success
          ? (parsed.data.deployment?.id ?? null)
          : null
        if (deploymentId === null) {
          // A Relay that answers without its deployment can't be followed.
          yield* finishPlanned(plan, {
            error: "The Relay didn't report this deployment",
            status: "unknown",
          })
          return null
        }
        yield* recordRelayDeploymentEffect(plan.record.id, deploymentId).pipe(
          Effect.retry({ schedule: whileMySqlIsAway }),
          Effect.orDie
        )
        publishAppDeploymentChange(input.relayId)
        return deploymentId
      }),
    })
    return relayDeploymentId === null
      ? null
      : runningRecord(plan, relayDeploymentId)
  })

const afterDeployment = (
  record: AppDeploymentRecord,
  named: (step: string) => string
) =>
  Effect.gen(function* () {
    // An app's updates follow what it runs now, by its current config.
    // Imported here, since image updates deploy through this module.
    yield* Activity.make({
      name: named("recheck"),
      execute: Effect.promise(
        () => import("@/lib/instance-updates.server")
      ).pipe(
        Effect.map(({ recheckInstanceImage }) =>
          recheckInstanceImage(
            "app",
            record.relayId,
            record.appId,
            record.triggeredBy
          )
        )
      ),
    })
    // A followed Kiln file's databases its commit dropped stay connected
    // while what the App runs may use them, until a deployment of that
    // commit succeeds. Best effort: one left is tried after the next.
    yield* Activity.make({
      name: named("disconnectDropped"),
      execute: loadAppDeploymentEffect(record.id).pipe(
        Effect.flatMap((ended) =>
          ended?.status !== "succeeded" || ended.commitSha === null
            ? Effect.void
            : Effect.promise(
                () => import("@/server/kiln-file-apply.server")
              ).pipe(
                Effect.flatMap(({ disconnectDroppedKilnDatabases }) =>
                  promiseEffect(() =>
                    disconnectDroppedKilnDatabases(
                      record.relayId,
                      record.appId,
                      ended.commitSha ?? ""
                    )
                  )
                )
              )
        ),
        Effect.catchCause((cause) =>
          logException(Cause.squash(cause), {
            operation: "Apps.deployment.disconnectDropped",
            attributes: { "app.deployment.id": record.id },
          })
        )
      ),
    })
    // What it runs now is checked for vulnerabilities at once, so a fix
    // shows without waiting for the next sweep.
    yield* Activity.make({
      name: named("scanSecurity"),
      execute: Effect.promise(() => import("@/lib/security-scans.server")).pipe(
        Effect.map(({ scanRelaySoon }) => scanRelaySoon(record.relayId))
      ),
    })
  })

// An App's deploy as the Relay takes it: the request every kind's deploy
// is, naming the kind beside its ID.
const deployRequest = ({ appId, ...deploy }: DeployPlan["payload"]) => ({
  ...deploy,
  id: appId,
  kind: "app" as const,
})

// The app's configuration and the registry logins it pulls its images with,
// as one save left them, so an old image is never sent with a new login. The
// logins are read as it's sent and kept nowhere else.
const configWithLogins = Effect.fnUntraced(
  function* ({ appId, relayId }: { appId: string; relayId: string }) {
    const database = yield* Database
    return yield* database.transaction("app_deploy_config", () =>
      Effect.gen(function* () {
        const app = yield* loadAppConfigEffect(relayId, appId)
        const opened = yield* openAppRegistryLoginsEffect(relayId, [appId])
        return { app, logins: opened.get(appId) ?? [] }
      })
    )
  },
  Effect.mapError((cause) => sendError("app_config")(cause))
)

// The payload as it's sent: the app's saved configuration, read now, a
// token made now to check out its commit, and its registry logins.
const asSent = (plan: DeployPlan) =>
  Effect.gen(function* () {
    const { app, logins } = yield* configWithLogins(plan.record)
    if (!app) {
      return yield* sendError("app_config")(new Error("App not found"))
    }
    // Nor once the app's deletion began, which stops what it finds running.
    const deletion = yield* findResourceDeletionEffect(
      plan.record.relayId,
      "app",
      plan.record.appId
    ).pipe(Effect.mapError(sendError("app_config")))
    if (
      deletion &&
      unfinishedDeletionStatuses.some((status) => status === deletion.status)
    ) {
      return yield* sendError("app_config")(
        new Error("The app is being deleted")
      )
    }
    // What was decided for one source doesn't deploy another: another
    // kind, image, or repository than the plan was made for, as after an
    // edit while it waited to be sent.
    const source =
      plan.token === null
        ? null
        : yield* loadAppGitHubSourceEffect(plan.record.appId).pipe(
            Effect.mapError(sendError("app_config"))
          )
    if (
      app.config.sourceType !== plan.record.sourceType ||
      (plan.image !== null && app.config.image !== plan.image) ||
      (plan.token !== null &&
        (source?.repositoryId !== plan.token.repositoryId ||
          source.branch !== plan.record.branch))
    ) {
      return yield* sendError("app_config")(
        new Error("The app's source changed; deploy it again")
      )
    }
    // A push's or poll's, only while the app still deploys them.
    if (
      (plan.record.trigger === "push" || plan.record.trigger === "poll") &&
      source?.autoDeploy === false
    ) {
      return yield* sendError("app_config")(
        new Error("Auto-deploy was turned off before this deployment was sent")
      )
    }
    if (app.storageInactive)
      return yield* sendError("storage_gateway")(
        new Error("This App's storage has moved or is waiting for a transfer.")
      )
    if (app.storageGateway) {
      const { syncRelayStorage } = yield* Effect.promise(
        () => import("@/effect/app-destinations")
      )
      yield* syncRelayStorage(plan.record.relayId).pipe(
        Effect.mapError(sendError("storage_gateway"))
      )
    }
    const { deploymentValues } = yield* Effect.promise(
      () => import("@/server/shared-values.server")
    )
    // One that can't be read says which: without it the app's image would
    // only be reported as missing.
    const registryLogins = yield* Effect.all(
      logins.map(({ login }) => login)
    ).pipe(Effect.mapError(sendError("registry_login")))
    const payload = {
      ...plan.payload,
      ...(registryLogins.length > 0 ? { registryLogins } : {}),
      ...(app.storageGateway ? { storageGateway: true as const } : {}),
      // The Brick its configuration was made from, which the Relay keeps
      // on what it deploys, to say which revision runs.
      ...(app.brick && {
        brick: { revision: app.brick.revision, source: app.brick.source },
      }),
      ...(app.peers ? { peers: app.peers } : {}),
      config: yield* deploymentValues(
        plan.record.relayId,
        plan.record.appId,
        app.config,
        { ...plan.record, brick: app.brick }
      ).pipe(Effect.mapError(sendError("app_config"))),
    }
    if (plan.token === null || payload.github === undefined) return payload
    const token = yield* checkoutToken(plan.token).pipe(
      Effect.mapError(sendError("github_token"))
    )
    return { ...payload, github: { ...payload.github, token } }
  })

const sendError = (code: string) => (cause: unknown) =>
  new RelayCommandError({
    code,
    message: errorMessage(cause),
    retryable: false,
  })

// What the reply to a send whose answer was lost would have said: the app
// as its Relay has it now, whose deployment is this one.
const currentDeployment = (input: DeployInput) =>
  Effect.gen(function* () {
    const relay = yield* enabledRelay(input.relayId)
    const app = yield* readRelayApp(relay, input.appId)
    if (!app?.deployment) {
      return yield* new RelayCommandError({
        code: "result_unavailable",
        message: "The Relay no longer has this deployment",
        retryable: false,
      })
    }
    return app as unknown
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof RelayCommandError
        ? cause
        : new RelayCommandError({
            code: "unexpected",
            message: errorMessage(cause),
            retryable: false,
          })
    )
  )

// Records how a deployment that never ran on its Relay ended.
const finishPlanned = (
  plan: DeployPlan,
  outcome: { error: string; status: "failed" | "unknown" }
) =>
  Effect.gen(function* () {
    const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString()
    const finished = yield* finishAppDeploymentEffect(plan.record.id, {
      ...outcome,
      finishedAt,
      rolling: null,
    }).pipe(Effect.retry({ schedule: whileMySqlIsAway }))
    if (!finished) return
    publishAppDeploymentChange(plan.record.relayId)
    yield* announceDeploymentEffect(runningRecord(plan, null), outcome.status)
  }).pipe(Effect.orDie)

/**
 * Asks an app to deploy, whatever asked: a push, a poll that found a new
 * commit, an image update found due, or a person's deploy, redeploy or
 * update. It queues the app's deployment, or joins the one waiting, so
 * every ask while the same deployment runs ahead makes one deployment
 * behind it, of the newest ask. A person's ask runs in their operation,
 * which refuses it while the app is replaced or removed.
 */
export const askAppDeploymentEffect = Effect.fn("Apps.deploy.ask")(
  function* (ask: {
    appId: string
    /** A new app's first deploy waits for its Relay to provision it. */
    awaitProvisioning?: boolean
    /** An update that is a newer revision of its Brick, already saved. */
    brick?: boolean
    /** A push's also names who pushed it, when the push said. */
    commit?: { actor?: PushActor; sha: string; source: string }
    image?: { digest: string; source: string }
    noCache?: boolean
    relayId: string
    trigger: AppDeploymentAsk
    userId?: string | null
    /**
     * How its Relay is told `userId` asked, as their operation has it
     * (`subject`): through a CLI credential, it names the credential.
     */
    subject?: string | undefined
  }) {
    return yield* queueDeployment({
      appId: ask.appId,
      relayId: ask.relayId,
      trigger: ask.trigger,
      ...(ask.commit && {
        commit: {
          ...(ask.commit.actor && { actor: ask.commit.actor }),
          source: ask.commit.source,
          value: ask.commit.sha,
        },
      }),
      ...(ask.image && {
        image: { source: ask.image.source, value: ask.image.digest },
      }),
      requestedBy: ask.userId ?? null,
      ...(ask.userId &&
        ask.subject &&
        ask.subject !== ask.userId && { requestedAs: ask.subject }),
      ...(ask.awaitProvisioning && { awaitProvisioning: true }),
      ...(ask.brick && { brick: true }),
      ...(ask.noCache && { noCache: true }),
    })
  }
)

const queueDeployment = Effect.fnUntraced(function* (
  asked: Omit<DeployInput, "follows">
) {
  // One that follows its Kiln file holds its configuration and DNS too,
  // to apply the file under. An App that can't be read holds neither.
  const follows = yield* loadAppKilnFileEffect(asked.relayId, asked.appId).pipe(
    Effect.map((kilnFile) => kilnFile !== null),
    Effect.catch(() => Effect.succeed(false))
  )
  // What joins a deployment waiting holds what that one does
  // (`asWaiting`): one asked before the App began or stopped following
  // is joined as it was asked, and says so when its turn comes if it
  // holds too little.
  const id = yield* queueDurableOperation(
    deployAppOperation,
    { ...asked, ...(follows && { follows: true }) },
    { key: appDeployKey(asked.relayId, asked.appId) }
  )
  publishAppDeploymentChange(asked.relayId)
  return id
})

/** What an app's deployments queue under, one waiting at a time. */
export const appDeployKey = (relayId: string, appId: string) =>
  `${relayId}/${appId}`

/**
 * Every minute: settles a deployment recorded as running that nothing
 * follows, as one from before deployments ran in lanes or a game server's
 * that a Hearth restart cut off, and checks the
 * branches of apps whose source GitHub can't push to, and of every app as
 * Hearth starts, asking those whose branch moved past what they last
 * deployed.
 */
export function startAppDeploymentPolling(): void {
  globalThis.kilnAppDeploymentPoller ??= forkAppWorker(
    Effect.gen(function* () {
      for (const record of yield* loadRunningAppDeploymentsEffect()) {
        // Its own operation follows it, while it runs.
        const operation = yield* loadOperation(record.id)
        if (operation?.state === "running" || operation?.state === "waiting") {
          continue
        }
        yield* checkAppDeploymentEffect(record).pipe(Effect.ignore)
      }
      // A game server's deployment a Hearth restart cut off.
      yield* settleStaleServerDeploymentsEffect().pipe(Effect.ignore)
      const sources = yield* loadAutoDeployGitHubSourcesEffect({
        polled: polledGitHubSources(),
      })
      for (const source of sources) yield* pollApp(source)
    }).pipe(
      Effect.catchCause((cause) =>
        logException(Cause.squash(cause), { operation: "Apps.deploy.poll" })
      ),
      Effect.repeat(Schedule.spaced(pollInterval)),
      Effect.asVoid
    )
  )
}

// Asks a polled app to deploy its branch's head once it's past what the
// app last deployed, as a push would. A failure is reported once.
const pollApp = (source: AppGitHubSource) =>
  Effect.gen(function* () {
    const key = `${source.relayId}:${source.appId}`
    const head = yield* branchHead(source).pipe(
      Effect.tap(() => Effect.sync(() => pollFailures.delete(key))),
      Effect.catch((cause) => {
        const message = errorMessage(cause)
        if (pollFailures.get(key) === message) return Effect.succeed(null)
        pollFailures.set(key, message)
        return logException(cause, {
          operation: "Apps.deploy.poll",
          attributes: { "app.id": source.appId, "relay.id": source.relayId },
        }).pipe(Effect.as(null))
      })
    )
    if (head === null) return
    const { head: last } = yield* latestAppDeploymentsEffect(source.appId)
    // Before a first deployment, the commit already present at creation
    // isn't a push. A new commit, even before the first poll, still is.
    if (last === null && source.baselineCommit === head) return
    // What's live is the newest, unless a push the branch has since moved back
    // from still waits, which this has deploy nothing.
    if (last?.commitSha === head) {
      const waiting = yield* waitingOperation(
        deployAppKind,
        appDeployKey(source.relayId, source.appId)
      )
      if (waiting === null) return
    }
    yield* askAppDeploymentEffect({
      appId: source.appId,
      commit: {
        sha: head,
        source: `${source.repositoryId}/${source.branch}`,
      },
      relayId: source.relayId,
      trigger: "poll",
    })
  })

// The commit a GitHub app's branch names now.
const branchHead = Effect.fnUntraced(function* (source: AppGitHubSource) {
  if (!source.connectionId) return null
  const connection = yield* loadGitHubConnectionCredentialEffect({
    id: source.connectionId,
  })
  const installation = connection.installation
  if (!installation || installation.suspended) return null
  const commit = yield* getGitHubCommitEffect(
    yield* githubInstallationTokenEffect(
      { appId: connection.appId, privateKey: connection.privateKey },
      installation.id
    ),
    source.repository,
    source.branch
  )
  return commit.sha
})

export function stopAppDeploymentPolling(): Promise<void> {
  const poller = globalThis.kilnAppDeploymentPoller
  globalThis.kilnAppDeploymentPoller = undefined
  return poller ? Effect.runPromise(Fiber.interrupt(poller)) : Promise.resolve()
}

if (import.meta.hot) import.meta.hot.dispose(() => stopAppDeploymentPolling())

/** Queues deployments of the apps a push to this branch reaches. */
export const deployPushedAppsEffect = Effect.fn("Apps.deploy.pushed")(
  function* (input: {
    /** Who pushed, or merged what was pushed; null when GitHub didn't say. */
    actor: PushActor | null
    branch: string
    /** The commit the push made its branch's head. */
    commitSha: string
    connectionId: string
    repositoryId: number
  }) {
    const sources = yield* loadAutoDeployGitHubSourcesEffect({
      connectionId: input.connectionId,
      repositoryId: input.repositoryId,
    })
    for (const source of sources) {
      if (source.branch === input.branch) {
        // GitHub may deliver the push that created the baseline late.
        if (
          source.baselineCommit === input.commitSha &&
          (yield* latestAppDeploymentsEffect(source.appId)).head === null
        )
          continue
        yield* askAppDeploymentEffect({
          appId: source.appId,
          commit: {
            ...(input.actor && { actor: input.actor }),
            sha: input.commitSha,
            source: `${input.repositoryId}/${input.branch}`,
          },
          relayId: source.relayId,
          trigger: "push",
        })
      }
    }
  }
)

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
