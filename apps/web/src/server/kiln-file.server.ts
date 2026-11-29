import {
  APP_SERVICE,
  brickAnswers,
  brickInputSensitive,
  brickInputs,
  brickInstallAnswers,
  defaultAppConfig,
  kilnFileInstall,
  kilnFileUnanswered,
  redactedBrickInputs,
  relayInstanceWebRouteStateSchema,
  type AppBrickWeb,
  type AppGitHubBuild,
  type BrickInput,
  type BrickInputValue,
  type BrickVariableValue,
  type KilnFile,
  type KilnInstall,
  type RelayInstanceWebRouteInput,
} from "@workspace/contracts"
import { Effect } from "effect"

import {
  loadAppGitHubSourceEffect,
  saveAppGitHubSourceEffect,
} from "@/effect/app-deployments"
import {
  getGitHubBranchHeadEffect,
  getGitHubRepositoryEffect,
} from "@/effect/github-api"
import { reserveInstanceIdEffect } from "@/effect/instance-ids"
import {
  appNameExistsEffect,
  changeAppEffect,
  loadAppBrickEffect,
  loadAppConfigEffect,
  loadAppOwnerIdEffect,
  type AppBrickRecord,
} from "@/effect/managed-apps"
import { promiseEffect, recoverPromise } from "@/effect/promise"
import { runAppEffect } from "@/effect/runtime"
import { isPlatformAdmin, requireRelayPermission } from "@/lib/access-control"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { developmentBypassUserId } from "@/lib/development-bypass"
import {
  kilnConfiguration,
  kilnFileSource,
  kilnRouteKey,
  readKilnFileAtEffect,
  readKilnMountedFilesEffect,
  readRepositoryKilnFileEffect,
  type RepositoryKilnFile,
} from "@/lib/kiln-file.server"
import { relayRpc } from "@/lib/relay-connection"
import { dnsKey } from "@/lib/dns-operations"
import { currentActingUser } from "@/operations/acting-user"
import { outsideOperation } from "@/operations/current"
import { exclusive, relayKey, resourceKey, shared } from "@/operations/lanes"
import {
  operation,
  runOperation,
  runOperationPromise,
  signedIn,
} from "@/operations/operation"
import { authorizedAppFor, publishAppChange } from "@/server/app-access"
import {
  brickVolumeLocks,
  makeBrickVolumes,
  type BrickVolume,
} from "@/server/app-brick-volumes.server"
import { makeBrickSecret } from "@/server/app-bricks.server"
import {
  addressNewApp,
  provisionConfiguredApp,
} from "@/server/app-create.server"
import { askAppDeploy } from "@/server/app-deploy-ask.server"
import { connectionToken } from "@/server/github-sync.server"
import { requiredRelay } from "@/server/managed-database-access"
import { resourceOperation } from "@/server/resource-operation.server"

// The Kiln file: a Brick kept in the repository an App deploys from. An App
// is installed from it once, or follows it, so each commit it deploys is
// read again and what the file says is the App's. Whatever a followed file
// changes, it changes as the App's owner.

/** How an App takes the Kiln file in its repository. */
export type KilnFileMode = "follow" | "once"

/** A repository's Kiln file, as whoever is installing from it sees it. */
export interface KilnFilePreview {
  /** The commit it was read at: its branch's newest. */
  commit: { message: string; sha: string }
  path: string
  /** What is wrong with it, when it can't be installed. */
  problem: string | null
  /** What it makes, when it can. */
  reads: {
    build: AppGitHubBuild
    buildPath: string
    domains: Array<string>
    environment: Array<string>
    files: Array<{ from: string | null; path: string }>
    /** Its questions, a sensitive one's own values left out. */
    inputs: Array<BrickInput>
    limits: boolean
    name: string
    ports: Array<string>
    volumes: Array<{ name: string | null; path: string }>
  } | null
}

function previewOf(file: KilnFile): NonNullable<KilnFilePreview["reads"]> {
  const { deploy } = file.recipe
  return {
    build: deploy?.type === "compose" ? "compose" : "dockerfile",
    buildPath: (deploy?.type !== "image" && deploy?.path) || "",
    domains: file.domains.map(({ host, path }) => `${host}${path ?? ""}`),
    environment: Object.keys(deploy?.env ?? {}),
    files: file.files.map((mounted) => ({
      from: "from" in mounted ? mounted.from : null,
      path: mounted.path,
    })),
    inputs: redactedBrickInputs(brickInputs(file.recipe)),
    limits: Object.keys(file.limits).length > 0,
    name: file.recipe.metadata.name,
    ports: (deploy?.ports ?? []).flatMap((port) =>
      (port.expose ?? "http") === "public" && port.host !== undefined
        ? [`${port.host}/${port.protocol ?? "tcp"}`]
        : []
    ),
    volumes: file.volumes.map((volume) => ({
      name: volume.name ?? null,
      path: volume.path,
    })),
  }
}

const previewed = (
  read: RepositoryKilnFile,
  commit: KilnFilePreview["commit"]
): KilnFilePreview => ({
  commit,
  path: read.path,
  problem: "problem" in read ? read.problem : null,
  reads: "file" in read ? previewOf(read.file) : null,
})

/**
 * The Kiln file at the top of a repository's branch, for whoever may use
 * the source it is read through: null when the repository has none.
 */
export async function previewKilnFile(
  user: AuthenticatedUser,
  data: { branch: string; connectionId: string; repository: string }
): Promise<KilnFilePreview | null> {
  const token = await connectionToken(user, data.connectionId)
  return runAppEffect(
    "kilnFile.preview",
    Effect.gen(function* () {
      const head = yield* getGitHubBranchHeadEffect(
        token,
        data.repository,
        data.branch
      )
      const read = yield* readRepositoryKilnFileEffect(
        token,
        data.repository,
        head.sha
      )
      return read === null
        ? null
        : previewed(read, { message: head.message, sha: head.sha })
    })
  )
}

const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause)

// Asks an App to deploy, as someone: null, or why it couldn't be asked. The
// App is as it was made or changed either way, and says why it didn't
// deploy.
const askedToDeploy = (
  user: AuthenticatedUser,
  ask: {
    appId: string
    awaitProvisioning?: boolean
    relayId: string
    trigger: "manual"
  }
) =>
  recoverPromise(
    () => runOperationPromise(askAppDeploy, ask, { user }).then(() => null),
    errorText
  )

// A Kiln file that can be installed, or its problem, said as an error.
function installable(read: RepositoryKilnFile | null, where: string): KilnFile {
  if (read === null) throw new Error(`${where} has no Kiln file`)
  if ("problem" in read) throw new Error(`${read.path}: ${read.problem}`)
  return read.file
}

// What a file's answers make, or what is wrong with them, said as an error.
function installed(
  path: string,
  file: KilnFile,
  answers: Readonly<Record<string, BrickInputValue>>
): KilnInstall {
  const made = kilnFileInstall(file, answers)
  if ("problem" in made) throw new Error(`${path}: ${made.problem}`)
  return made.install
}

// What an App keeps of its answers: those someone gave, and the secrets
// Kiln made. An answer that is only the file's own default isn't kept, so
// it follows the file when a commit changes the default.
function keptAnswers(
  file: KilnFile,
  answers: Readonly<Record<string, BrickInputValue>>
): Record<string, BrickInputValue> {
  const inputs = brickInputs(file.recipe)
  const defaults = brickAnswers(inputs, {})
  return Object.fromEntries(
    Object.entries(answers).filter(
      ([key, value]) =>
        inputs.some((input) => input.key === key) &&
        !Object.is(defaults[key], value)
    )
  )
}

// Where its website answers, which a domain is routed to.
function webOf(path: string, install: KilnInstall): AppBrickWeb | undefined {
  if (install.domains.length > 0 && install.deploy.web === undefined) {
    throw new Error(
      `${path}: A domain needs a port its website answers on, in deploy.ports`
    )
  }
  return install.deploy.web
}

export interface CreateKilnAppInput {
  autoDeploy: boolean
  branch: string
  connectionId: string
  // The same for every try of one create, so a retry gets the same ID.
  idempotencyKey: string
  mode: KilnFileMode
  name: string
  relayId: string
  repository: string
  /** Its Kiln file's answers. */
  variables?: Record<string, BrickVariableValue>
}

interface PreparedKilnApp {
  autoDeploy: boolean
  branch: string
  build: AppGitHubBuild
  connectionId: string
  id: string
  made: ReturnType<typeof kilnConfiguration>
  mode: KilnFileMode
  name: string
  path: string
  relayId: string
  repository: { fullName: string; id: number }
  volumes: ReadonlyArray<BrickVolume>
  web: AppBrickWeb | undefined
}

// Holds the App it creates and the volumes its folders are kept on, by the
// IDs they were given, and its Relay shared, so the Relay isn't removed
// meanwhile. The file was read before, as the person installing it, so what
// it holds is settled when its turn comes.
const createKilnApp = operation<PreparedKilnApp>()({
  name: "app.kilnFile.create",
  doing: "Creating this App",
  authorize: ({ input, user }) =>
    signedIn(user).pipe(
      Effect.tap((person) =>
        promiseEffect(async () => {
          await requireRelayPermission({
            permission: "app.create",
            relayId: input.relayId,
            user: person,
          })
          // A published port is reached without the proxy, so it takes
          // what publishing one in an App's settings does.
          if (input.made.config.ports.length > 0) {
            await requireRelayPermission({
              permission: "app.manage",
              relayId: input.relayId,
              user: person,
            })
          }
        })
      )
    ),
  locks: ({ input }) => [
    exclusive(resourceKey("app", input.relayId, input.id)),
    shared(relayKey(input.relayId)),
    ...brickVolumeLocks(input.relayId, input.volumes),
  ],
  run: ({ context: user, input }) =>
    promiseEffect(async () => {
      const relay = await requiredRelay(input.relayId)
      if (
        await runAppEffect(
          "apps.name.preflight",
          appNameExistsEffect(relay.id, input.name)
        )
      ) {
        throw new Error(
          `An app named "${input.name}" already exists on ${relay.name}`
        )
      }
      const { environment, mounts, ...deploys } = input.made.config
      const made = await provisionConfiguredApp(user, relay, {
        // Installed once, it follows nothing: every part of it is its
        // owner's from the start.
        brick: input.mode === "follow" ? input.made.record : undefined,
        databaseIds: [],
        deploys,
        environment,
        id: input.id,
        mounts,
        name: input.name,
        volumes: input.volumes,
      })
      await runAppEffect(
        "apps.github.source.save",
        saveAppGitHubSourceEffect({
          appId: made.id,
          autoDeploy: input.autoDeploy,
          branch: input.branch,
          build: input.build,
          connectionId: input.connectionId,
          createdBy: user.id,
          path: input.path,
          repository: input.repository.fullName,
          repositoryId: input.repository.id,
        })
      )
      return { id: made.id, relayId: relay.id }
    }),
  audit: ({ input }) => ({
    id: input.id,
    kind: "app",
    relayId: input.relayId,
  }),
})

/**
 * Creates an App from the Kiln file in a repository, as whoever installs
 * it, and asks for its first deployment. Installed once, the file is read
 * now and never again; followed, every commit the App deploys is read, and
 * what the file sets is the file's from then on.
 */
export async function createAppFromKilnFile(
  user: AuthenticatedUser,
  data: CreateKilnAppInput
) {
  const token = await connectionToken(user, data.connectionId)
  const { file, head, path, repository } = await runAppEffect(
    "kilnFile.install.read",
    Effect.gen(function* () {
      const found = yield* getGitHubRepositoryEffect(token, data.repository)
      const tip = yield* getGitHubBranchHeadEffect(
        token,
        found.full_name,
        data.branch
      )
      const read = yield* readRepositoryKilnFileEffect(
        token,
        found.full_name,
        tip.sha
      )
      return {
        file: installable(read, found.full_name),
        head: tip,
        path: read?.path ?? "",
        repository: found,
      }
    })
  )
  const answers = brickInstallAnswers(
    file.recipe,
    data.variables ?? {},
    makeBrickSecret
  )
  const unanswered = kilnFileUnanswered(file, answers)[0]
  if (unanswered) throw new Error(`${unanswered.label} is required`)
  const install = installed(path, file, answers)
  const web = webOf(path, install)
  const files = await runAppEffect(
    "kilnFile.install.files",
    readKilnMountedFilesEffect(
      token,
      repository.full_name,
      head.sha,
      install.files
    )
  )
  const id = await runAppEffect(
    "apps.create.reserveId",
    reserveInstanceIdEffect(
      "app",
      `app.kilnFile.create:${user.id}:${data.idempotencyKey}`
    )
  )
  const made = kilnConfiguration({
    answers: keptAnswers(file, answers),
    app: { id, name: data.name },
    commit: head.sha,
    config: { ...defaultAppConfig, sourceType: "github" },
    domains: install.domains,
    files,
    held: null,
    install,
    name: file.recipe.metadata.name,
    path,
    source: kilnFileSource(repository.full_name, data.branch, path),
  })
  const created = await runOperationPromise(
    createKilnApp,
    {
      autoDeploy: data.autoDeploy,
      branch: data.branch,
      build: install.deploy.type,
      connectionId: data.connectionId,
      id,
      made,
      mode: data.mode,
      name: data.name,
      path: install.deploy.path,
      relayId: data.relayId,
      repository: { fullName: repository.full_name, id: repository.id },
      volumes: made.volumes,
      web,
    },
    { user }
  )
  // Its domains, or an address of Kiln's when the file names none. An App
  // is made either way, and says what it couldn't be given.
  let routeError: string | null = null
  if (install.domains.length > 0 && web !== undefined) {
    routeError = await recoverPromise(
      () =>
        serveKilnDomains(user, created, {
          domains: install.domains,
          held: [],
          web,
        }).then(() => null),
      errorText
    )
  } else {
    await addressNewApp(user, { ...created, web })
  }
  const deployError = await askedToDeploy(user, {
    appId: created.id,
    awaitProvisioning: true,
    relayId: created.relayId,
    trigger: "manual",
  })
  return { ...created, deployError, routeError }
}

/**
 * Routes an App's website to the domains its Kiln file names, beside the
 * routes its owner added themselves. A domain the file named before and
 * no longer does loses its route. Answers with what changed.
 */
async function serveKilnDomains(
  user: AuthenticatedUser,
  app: { id: string; relayId: string },
  wanted: {
    domains: KilnInstall["domains"]
    /** The routes the file served before, each by its hostname and path. */
    held: ReadonlyArray<string>
    web: AppBrickWeb | undefined
  }
): Promise<Array<string>> {
  if (wanted.domains.length === 0 && wanted.held.length === 0) return []
  const relay = await requiredRelay(app.relayId)
  const state = relayInstanceWebRouteStateSchema.parse(
    await relayRpc(
      relay,
      "instance.network.routes.read",
      { id: app.id, kind: "app" },
      30_000,
      user.id
    )
  )
  const keys = new Set(wanted.domains.map((domain) => kilnRouteKey(domain)))
  const held = new Set(wanted.held)
  const service = wanted.web?.service ?? APP_SERVICE
  const routes: Array<RelayInstanceWebRouteInput> = [
    ...state.routes.filter(
      (route) =>
        !keys.has(kilnRouteKey(route)) && !held.has(kilnRouteKey(route))
    ),
    ...wanted.domains.map((domain) => {
      const existing = state.routes.find(
        (route) => kilnRouteKey(route) === kilnRouteKey(domain)
      )
      return {
        ...(existing ? { id: existing.id } : {}),
        hostname: domain.hostname,
        httpsRedirect: existing?.httpsRedirect ?? true,
        name: existing?.name ?? "",
        path: domain.path,
        redirect: null,
        service,
        stripPrefix: existing?.stripPrefix ?? true,
        targetPort: wanted.web?.port ?? null,
        www: domain.www,
      }
    }),
  ]
  const shape = (route: RelayInstanceWebRouteInput) =>
    JSON.stringify([
      route.hostname,
      route.path ?? null,
      route.redirect ?? null,
      route.service ?? APP_SERVICE,
      route.targetPort,
      route.www ?? "none",
    ])
  const before = state.routes.map(shape).sort().join("\n")
  if (routes.map(shape).sort().join("\n") === before) return []
  const { saveWebRoutes } = await import("@/server/web-routes.server")
  await runOperationPromise(
    saveWebRoutes,
    {
      byKilnFile: true,
      relayId: app.relayId,
      resourceId: app.id,
      resourceType: "app",
      routes,
    },
    { initiator: "system", user }
  )
  const served = new Set(state.routes.map((route) => kilnRouteKey(route)))
  return [
    ...[...keys].filter((key) => !served.has(key)).map((key) => `Added ${key}`),
    ...[...held]
      .filter((key) => served.has(key) && !keys.has(key))
      .map((key) => `Removed ${key}`),
  ]
}

interface ApplyKilnFileInput {
  answers: Record<string, BrickInputValue>
  appId: string
  commit: string
  files: ReadonlyArray<{ content: string; path: string }>
  install: KilnInstall
  name: string
  relayId: string
}

// Holds the App's configuration, as any change to it does, and its DNS, for
// the routes it saves; and takes what changing them takes of whoever it acts
// as: the App's owner.
const applyKilnFile = resourceOperation({
  kind: "app",
  id: (input: ApplyKilnFileInput) => input.appId,
  name: "app.kilnFile.apply",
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
  doing: "Applying its Kiln file",
  permission: () => "app.manage",
  run: async (user, input) => {
    const { app, relay } = await authorizedAppFor(user, input, "app.manage")
    const follows = app.brick
    if (!follows?.file) throw new Error("This App follows no Kiln file")
    const source = await runAppEffect(
      "apps.github.source",
      loadAppGitHubSourceEffect(input.appId)
    )
    if (!source) throw new Error("This App deploys from no repository")
    const configured = (held: AppBrickRecord, config: typeof app.config) =>
      kilnConfiguration({
        answers: input.answers,
        app: { id: app.appId, name: app.name },
        commit: input.commit,
        config,
        domains: input.install.domains,
        files: input.files,
        held,
        install: input.install,
        name: input.name,
        path: held.file?.path ?? "",
        source: held.source,
      })
    const planned = configured(follows, app.config)
    // Before its configuration says it mounts them.
    await makeBrickVolumes(user, relay, planned.volumes)
    // Its routes come before its configuration: they are what another
    // App, or someone's DNS, can refuse, and a refusal leaves the App as
    // it was.
    const routed = await serveKilnDomains(
      user,
      { id: app.appId, relayId: relay.id },
      {
        domains: input.install.domains,
        held: follows.file.domains,
        web: input.install.deploy.web,
      }
    )
    // Decided again against the configuration saved by then.
    await runAppEffect(
      "apps.kilnFile.apply",
      changeAppEffect(relay.id, app.appId, ({ brick, config }) =>
        brick?.file
          ? Effect.succeed(
              (({ config: next, record }) => ({ brick: record, config: next }))(
                configured(brick, config)
              )
            )
          : Effect.fail(new Error("This App follows no Kiln file"))
      )
    )
    // What it builds, and from where in its repository.
    if (
      source.build !== input.install.deploy.type ||
      source.path !== input.install.deploy.path
    ) {
      await runAppEffect(
        "apps.github.source.save",
        saveAppGitHubSourceEffect({
          ...source,
          build: input.install.deploy.type,
          path: input.install.deploy.path,
        })
      )
      planned.changes.push(`Builds ${input.install.deploy.path} now`)
    }
    publishAppChange(relay.id, false)
    return { changes: [...planned.changes, ...routed] }
  },
})

// The person a followed Kiln file acts as: the App's owner, as their account
// stands now.
async function owner(relayId: string, appId: string, path: string) {
  const ownerId = await runAppEffect(
    "apps.owner",
    loadAppOwnerIdEffect(relayId, appId)
  )
  if (ownerId === null) {
    throw new Error(
      `This App has no owner for ${path} to act as. Give it one, or stop following the file.`
    )
  }
  const base = {
    email: "",
    emailVerified: false,
    id: ownerId,
    name: "",
    twoFactorEnabled: false,
  }
  if (ownerId === developmentBypassUserId) {
    return {
      ...base,
      emailVerifiedAt: new Date(0).toISOString(),
      isDevelopmentBypass: true,
      legacyVerificationRecordedAt: null,
      manuallyVerifiedAt: null,
      role: "admin",
      status: "enabled",
    } satisfies AuthenticatedUser
  }
  return runAppEffect(
    "operations.actingUser",
    currentActingUser(ownerId, {
      ...base,
      isDevelopmentBypass: false,
      role: "user",
    }).pipe(
      Effect.mapError(
        () =>
          new Error(
            `This App's owner can no longer act, so ${path} wasn't applied. Give it another owner, or stop following the file.`
          )
      )
    )
  )
}

/**
 * Makes a followed App's configuration again from the Kiln file at the
 * commit it is about to deploy, as its owner. Answers with the inputs the
 * file asks that have no value yet, when the deployment has to wait for
 * them; otherwise with what the file changed. A file that is gone, or
 * can't be read or applied, fails, and the App stays as it was.
 */
export async function applyFollowedKilnFile(input: {
  appId: string
  commit: string
  /** Whether what deploys it holds the App whole, as a move of it does. */
  held: boolean
  relayId: string
  repository: string
  token: string
}): Promise<{ changes: Array<string> } | { waiting: string }> {
  const app = await runAppEffect(
    "apps.config.internal",
    loadAppConfigEffect(input.relayId, input.appId)
  )
  const follows = app?.brick
  if (!app || !follows?.file) return { changes: [] }
  const { path } = follows.file
  const user = await owner(input.relayId, input.appId, path)
  const read = await runAppEffect(
    "kilnFile.read",
    readKilnFileAtEffect(
      input.token,
      input.repository,
      path,
      input.commit
    ).pipe(
      Effect.mapError(
        () =>
          new Error(
            `${path} isn't in this commit. Put it back, or stop following the file.`
          )
      )
    )
  )
  const file = installable(read, input.repository)
  // The answers it has that the file still asks for, and what a question
  // it newly asks comes to: its default, or a secret made for it.
  const asked = new Set(brickInputs(file.recipe).map(({ key }) => key))
  const answers = brickInstallAnswers(
    file.recipe,
    Object.fromEntries(
      Object.entries(follows.answers).filter(([key]) => asked.has(key))
    ),
    makeBrickSecret
  )
  const unanswered = kilnFileUnanswered(file, answers)
  if (unanswered.length > 0) {
    const labels = unanswered.map(({ label }) => label).join(", ")
    return {
      waiting: `${path} asks for ${labels}, which ${unanswered.length > 1 ? "have" : "has"} no value yet. Answer on the App's page to deploy this commit.`,
    }
  }
  const install = installed(path, file, answers)
  webOf(path, install)
  const files = await runAppEffect(
    "kilnFile.files",
    readKilnMountedFilesEffect(
      input.token,
      input.repository,
      input.commit,
      install.files
    )
  )
  const apply = () =>
    runAppEffect(
      "apps.kilnFile.apply",
      (
        runOperation(
          applyKilnFile,
          {
            answers: keptAnswers(file, answers),
            appId: input.appId,
            commit: input.commit,
            files,
            install,
            name: file.recipe.metadata.name,
            relayId: input.relayId,
          },
          // Kiln's own work, for its owner: it waits its turn behind an
          // edit.
          { initiator: "system", user }
        ) as Effect.Effect<{ changes: Array<string> }, unknown, never>
      ).pipe(
        // Withdrawn if its turn never comes, as behind a deletion that is
        // itself waiting for this deployment: the deployment fails, and
        // nothing was changed.
        Effect.timeoutOrElse({
          duration: "2 minutes",
          orElse: () =>
            Effect.fail(
              new Error(
                `${path} couldn't be applied: the App was busy. Deploy it again.`
              )
            ),
        })
      )
    )
  // A deployment holds only the App's `#deploy`, for as long as a build
  // takes, and its owner goes on changing the rest of it meanwhile. So the
  // file is applied as an operation of its own, beside the deployment that
  // waits for it, holding the App's configuration only while it is saved.
  // What holds the App whole already holds what applying it takes.
  return input.held ? apply() : outsideOperation(apply)
}

// A token that reads the App's repository, for whoever may read the App.
async function sourceToken(appId: string) {
  const source = await runAppEffect(
    "apps.github.source",
    loadAppGitHubSourceEffect(appId)
  )
  if (!source?.connectionId) {
    throw new Error("The app's GitHub source was removed; choose another")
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
    throw new Error("The GitHub App can't read this repository")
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

/** The Kiln file an App follows, as its page shows it. */
export interface AppKilnFileView {
  /** The commit its configuration was last made from; empty before one. */
  commit: string
  /**
   * Its questions as its branch's newest commit asks them, each with
   * whether it has an answer. A sensitive one's answer is never sent.
   */
  inputs: Array<{
    answer: BrickInputValue | null
    answered: boolean
    input: BrickInput
  }>
  path: string
  /** What is wrong with the file at its branch's newest commit. */
  problem: string | null
  repository: string
  /** Whether a deployment waits for an answer. */
  waiting: boolean
}

/**
 * The Kiln file an App follows, read at its branch's newest commit, with
 * the answers it has: for whoever may change the App, since its questions
 * are part of its configuration.
 */
export async function getAppKilnFile(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
): Promise<AppKilnFileView | null> {
  const { app } = await authorizedAppFor(user, data, "app.manage")
  const follows = app.brick
  if (!follows?.file) return null
  const { source, token } = await sourceToken(data.appId)
  const read = await runAppEffect(
    "kilnFile.read",
    readKilnFileAtEffect(
      token,
      source.repository,
      follows.file.path,
      source.branch
    ).pipe(
      Effect.catch(() =>
        Effect.succeed({
          path: follows.file?.path ?? "",
          problem: "It isn't in the repository any more",
        } satisfies RepositoryKilnFile)
      )
    )
  )
  const inputs = "file" in read ? brickInputs(read.file.recipe) : []
  const unanswered =
    "file" in read
      ? new Set(
          kilnFileUnanswered(read.file, follows.answers).map(({ key }) => key)
        )
      : new Set<string>()
  // Each as it stands: what someone answered, or the file's own default.
  const answers = brickAnswers(inputs, follows.answers)
  return {
    commit: follows.file.commit,
    inputs: redactedBrickInputs(inputs).map((input) => {
      const answered = Object.hasOwn(answers, input.key)
      return {
        answer:
          answered && !brickInputSensitive(input)
            ? (answers[input.key] ?? null)
            : null,
        answered,
        input,
      }
    }),
    path: follows.file.path,
    problem: "problem" in read ? (read.problem ?? null) : null,
    repository: source.repository,
    waiting: unanswered.size > 0,
  }
}

interface AnswerKilnFileInput {
  answers: Record<string, BrickVariableValue>
  appId: string
  relayId: string
}

// Its answers are part of its configuration, and are held with it.
const answerKilnFile = resourceOperation({
  kind: "app",
  id: (input: AnswerKilnFileInput) => input.appId,
  name: "app.kilnFile.answer",
  lock: { part: "config" },
  doing: "Saving its Kiln file's answers",
  permission: () => "app.manage",
  run: async (user, input) => {
    const { relay } = await authorizedAppFor(user, input, "app.manage")
    await runAppEffect(
      "apps.kilnFile.answer",
      changeAppEffect(relay.id, input.appId, ({ brick, config }) =>
        brick?.file
          ? Effect.succeed({
              brick: {
                ...brick,
                answers: { ...brick.answers, ...input.answers },
              },
              config,
            })
          : Effect.fail(new Error("This App follows no Kiln file"))
      )
    )
    publishAppChange(relay.id, false)
    return { saved: true as const }
  },
})

/**
 * Saves answers to a followed Kiln file's questions and asks the App to
 * deploy, which reads the file again with them. A question the file doesn't
 * ask is forgotten by the deployment that reads it.
 */
export async function answerAppKilnFile(
  user: AuthenticatedUser,
  data: AnswerKilnFileInput
) {
  await runOperationPromise(answerKilnFile, data, { user })
  const deployError = await askedToDeploy(user, {
    appId: data.appId,
    relayId: data.relayId,
    trigger: "manual",
  })
  return { deployError }
}

interface FollowKilnFileInput {
  appId: string
  relayId: string
}

// Starts with nothing held: the deployment that follows reads the file and
// takes what it sets. Its owner's to turn on, since the file acts as them.
const followKilnFile = resourceOperation({
  kind: "app",
  id: (input: FollowKilnFileInput) => input.appId,
  name: "app.kilnFile.follow",
  lock: { part: "config" },
  doing: "Following its Kiln file",
  permission: () => "app.manage",
  run: async (user, input) => {
    const { app, relay } = await authorizedAppFor(user, input, "app.manage")
    await requireKilnFileOwner(user, input)
    if (app.brick) {
      throw new Error(
        app.brick.file
          ? "This App already follows its Kiln file"
          : `This App follows a Brick, ${app.brick.name}. Detach it first.`
      )
    }
    if (app.config.sourceType !== "github") {
      throw new Error("Only an App that deploys from a repository has one")
    }
    const { source, token } = await sourceToken(input.appId)
    const read = await runAppEffect(
      "kilnFile.read",
      readRepositoryKilnFileEffect(token, source.repository, source.branch)
    )
    const file = installable(read, source.repository)
    const path = read?.path ?? ""
    await runAppEffect(
      "apps.kilnFile.follow",
      changeAppEffect(relay.id, input.appId, ({ brick, config }) =>
        brick
          ? Effect.fail(new Error("This App follows a Brick already"))
          : Effect.succeed({
              brick: {
                answers: {},
                environment: [],
                file: { commit: "", domains: [], files: [], limits: {}, path },
                name: file.recipe.metadata.name,
                revision: 1,
                source: kilnFileSource(source.repository, source.branch, path),
                volumes: [],
              } satisfies AppBrickRecord,
              config,
            })
      )
    )
    publishAppChange(relay.id, false)
    return { path }
  },
})

/**
 * Whoever may have an App follow its Kiln file: its owner, since the file
 * acts as them from then on, or an administrator.
 */
async function requireKilnFileOwner(
  user: AuthenticatedUser,
  data: { appId: string; relayId: string }
) {
  if (isPlatformAdmin(user)) return
  const ownerId = await runAppEffect(
    "apps.owner",
    loadAppOwnerIdEffect(data.relayId, data.appId)
  )
  if (ownerId !== user.id) {
    throw new Error(
      "Only the App's owner can have it follow its Kiln file: the file acts as them"
    )
  }
}

/**
 * Has an App that deploys from a repository follow the Kiln file there,
 * and asks for the deployment that reads it.
 */
export async function followAppKilnFile(
  user: AuthenticatedUser,
  data: FollowKilnFileInput
) {
  const followed = await runOperationPromise(followKilnFile, data, { user })
  const deployError = await askedToDeploy(user, {
    appId: data.appId,
    relayId: data.relayId,
    trigger: "manual",
  })
  return { ...followed, deployError }
}

/**
 * Refuses a save of an App's web routes that changes one its Kiln file
 * serves: the file would put it back when it next deploys.
 */
export async function refuseHeldRoutes(
  user: AuthenticatedUser,
  app: { appId: string; relayId: string },
  routes: ReadonlyArray<RelayInstanceWebRouteInput>
) {
  // Only its Brick is read, never its configuration. One that can't be
  // read holds nothing: its routes are still someone's to save.
  const brick = await runAppEffect(
    "apps.brick",
    loadAppBrickEffect(app.relayId, app.appId).pipe(
      Effect.catch(() => Effect.succeed(null))
    )
  )
  const file = brick?.file
  if (!file || file.domains.length === 0) return
  const current = relayInstanceWebRouteStateSchema.parse(
    await relayRpc(
      await requiredRelay(app.relayId),
      "instance.network.routes.read",
      { id: app.appId, kind: "app" },
      30_000,
      user.id
    )
  ).routes
  const shape = (
    list: ReadonlyArray<RelayInstanceWebRouteInput>,
    key: string
  ) => {
    const route = list.find((item) => kilnRouteKey(item) === key)
    return route
      ? JSON.stringify([
          route.redirect ?? null,
          route.service ?? APP_SERVICE,
          route.targetPort,
          route.www ?? "none",
        ])
      : null
  }
  const changed = file.domains.find(
    (key) => shape(routes, key) !== shape(current, key)
  )
  if (changed !== undefined) {
    throw new Error(
      `${changed} is set by ${file.path} in its repository. Change it there, or stop following the file.`
    )
  }
}
