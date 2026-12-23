import { showTagWarning, useNewInstanceTags } from "@/components/tags"
import {
  BrickSetup,
  editableBrickOptions,
  BrickOptions,
} from "@/components/brick-setup"
import { instanceAliasSchema } from "@workspace/contracts/instance-alias"
import { AliasInput } from "@/components/instance-alias"
import { ReferencePicker } from "@/components/reference-picker"
import { requestedFields, type RequestedField } from "@/lib/shared-values"
import { InitialVariables } from "@/components/shared-values"
import { GatewayFields } from "./destinations"
import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import {
  appBrickDeploy,
  brickInstallAnswers,
  type AppBrickDeployType,
  type AppBrickPublishedPort,
} from "@workspace/contracts/app-bricks"
import { appVariableReference } from "@workspace/contracts/app-environment"
import { brickInputs, type Brick } from "@workspace/contracts/brick-recipe"
import { groupBrickInstall } from "@workspace/contracts/group-bricks"
import type { BrickVariableValue } from "@workspace/contracts/relay-instance"
import { LoaderCircle, Plus, Rocket } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import {
  AppDatabaseFields,
  appDatabaseInput,
  noAppDatabase,
  type AppDatabaseDraft,
} from "@/components/app/app-database-fields"
import {
  AddAppKilnDatabases,
  type ChosenKilnDatabase,
  type KilnDatabaseChoices,
} from "@/components/app/add-app-kiln-databases"
import {
  AddAppKilnFile,
  type KilnFileChoice,
} from "@/components/app/add-app-kiln-file"
import {
  GitHubSourceFields,
  emptyGitHubSourceDraft,
  githubSourceDraftChosen,
  githubSourceDraftReady,
  type GitHubSourceDraft,
} from "@/components/app/app-github-source-fields"
import {
  RegistryLoginField,
  useRegistryLoginPicks,
} from "@/components/registries/registry-login-field"
import type { AddableKind } from "@/components/brick-kinds"
import {
  BrickRelayField,
  useBrickRelayReady,
  type BrickRelayOption,
} from "@/components/brick-relay-field"
import { OfferedBrickBrowser } from "@/components/offered-brick-browser"
import { defaultBrickVariables } from "@/lib/brick-variables"
import { infraRelayOptionsQueryOptions } from "@/lib/infra-directory"
import {
  appBricksQueryOptions,
  queryKeys,
  repositoryKilnFileQueryOptions,
} from "@/lib/query-options"
import { useIdempotencyKey } from "@/lib/use-idempotency-key"
import { createApp } from "@/server/apps"
import { createInstanceGroup } from "@/server/instance-groups"
import { createKilnFileApp } from "@/server/kiln-file"

const NO_RELAYS: ReadonlyArray<BrickRelayOption> = []

// A Brick's answers as they are checked here, before Kiln has made its
// secrets: each stands in for the one it will make.
const withSecretsToCome = (
  brick: Brick,
  variables: Record<string, BrickVariableValue>
) => brickInstallAnswers(brick, variables, () => "made-when-installed")

/** What a new App is asked to be. */
interface NewAppValues {
  /** The Brick it is installed from, by its source. */
  brick: string
  database: AppDatabaseDraft
  /**
   * How it takes its repository's Kiln file, when it is made from that: its
   * settings are the file's then, and its Brick and database aren't asked.
   */
  kilnFile: "follow" | "init" | null
  /**
   * What its Kiln file's databases are, by key: one already on its Relay,
   * by ID, or a new one when left out.
   */
  kilnDatabases: Record<string, string>
  /** Whether it and the databases its Kiln file makes are kept in a group. */
  references: Array<RequestedField & { sourceId: string }>
  kilnVariables: Array<{ name: string; sourceId: string }>
  alias?: string
  kilnGroup: boolean
  name: string
  /** The saved registry logins it pulls its images with, by ID. */
  registryLogins: string[]
  relayId: string
  /** Where a Brick that builds a file finds it. Null, it is written later. */
  repository: GitHubSourceDraft | null
  /** Its Brick's answers. */
  variables: Record<string, BrickVariableValue>
}

// The Apps in the Add instance dialog: Kiln's App Bricks, and what a new one
// is asked. Its Brick says what it deploys; a Brick that builds a file is
// also asked where the file is.
export const AddAppPane = React.memo(function AddAppPane({
  kinds,
  onClose,
  onKindChange,
}: {
  kinds: ReadonlyArray<AddableKind>
  onClose: () => void
  onKindChange: (kind: AddableKind) => void
}) {
  const tags = useNewInstanceTags("app")
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const bricksQuery = useQuery(appBricksQueryOptions())
  const { data: relays = NO_RELAYS } = useQuery({
    ...infraRelayOptionsQueryOptions("app"),
    select: creatableRelays,
  })
  // Trying the same create again reuses its key, so it reuses its IDs.
  const idempotencyKeyFor = useIdempotencyKey()
  const create = useMutation({
    mutationFn: async ({
      database,
      kilnDatabases,
      kilnFile,
      kilnGroup,
      references,
      kilnVariables,
      repository,
      ...values
    }: NewAppValues) => {
      // Its Kiln file says what it is, so that makes it, and gives it its
      // source as the one below is saved.
      if (kilnFile && repository) {
        const made = {
          tagIds: tags.ids(values.relayId),
          autoDeploy: repository.autoDeploy,
          branch: repository.branch,
          connectionId: repository.connectionId,
          databases: kilnDatabases,
          references,
          variables: kilnVariables,
          group: kilnGroup,
          mode: kilnFile,
          name: values.name,
          ...(values.alias && { alias: values.alias }),
          registryLogins: values.registryLogins,
          relayId: values.relayId,
          repository: repository.repository,
        }
        const created = await createKilnFileApp({
          data: { ...made, idempotencyKey: idempotencyKeyFor(made) },
        })
        return {
          created: { ...created, deployError: null },
          groupError: created.groupError,
          routeError: created.routeError,
          sourceError: created.sourceError,
        }
      }
      const input = {
        ...values,
        tagIds: tags.ids(values.relayId),
        references,
        sharedVariables: kilnVariables,
        database: appDatabaseInput(database, values.name),
        // A source it can't save is set on its page; the App is made.
        ...(repository && {
          source: {
            autoDeploy: repository.autoDeploy,
            branch: repository.branch,
            connectionId: repository.connectionId,
            kind: "repository" as const,
            path: repository.path.trim(),
            repository: repository.repository,
          },
        }),
      }
      const created = await createApp({
        data: { ...input, idempotencyKey: idempotencyKeyFor(input) },
      })
      return {
        created,
        groupError: null,
        routeError: null,
        sourceError: created.sourceError,
      }
    },
    onSuccess: async ({ created, groupError, routeError, sourceError }) => {
      showTagWarning(created)
      if (sourceError) {
        showToast({
          message: `App created, but its repository wasn't saved: ${sourceError}`,
          type: "error",
        })
      } else if (created.deployError) {
        showToast({
          message: `App created, but it wasn't deployed: ${created.deployError}`,
          type: "error",
        })
      }
      // From a Kiln file, it can be made without the routes the file says.
      if (routeError) {
        showToast({
          message: `App created, but its routes weren't saved: ${routeError}`,
          type: "warning",
        })
      }
      if (groupError) {
        showToast({
          message: `App created, but it wasn't put in a group: ${groupError}`,
          type: "warning",
        })
      }
      // The App's page resolves it from the directory, so the directory has
      // it before the page opens.
      await queryClient.invalidateQueries({ queryKey: queryKeys.apps.all })
      onClose()
      await navigate({ params: { appId: created.id }, to: "/app/$appId/info" })
    },
  })

  // A group Brick makes an App with what it needs beside it.
  const install = useMutation({
    mutationFn: (values: NewGroupValues) =>
      createInstanceGroup({
        data: { ...values, idempotencyKey: idempotencyKeyFor(values) },
      }),
    onSuccess: async (created) => {
      showTagWarning(created)
      if (created.deployError) {
        showToast({
          message: `Installed, but not deployed: ${created.deployError}`,
          type: "error",
        })
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.apps.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.databases.all }),
      ])
      onClose()
      const [app] = created.apps
      const [database] = created.databases
      if (app) {
        await navigate({ params: { appId: app.id }, to: "/app/$appId/info" })
      } else if (database) {
        await navigate({
          params: { databaseId: database.id },
          to: "/db/$databaseId/info",
        })
      }
    },
  })
  const pending = create.isPending || install.isPending

  return (
    <OfferedBrickBrowser
      bricks={bricksQuery.data?.bricks}
      canAddCustomBrick={bricksQuery.data?.canAddCustomBrick}
      customBricks={bricksQuery.data?.customBricks}
      disabled={pending}
      emptyMessage="No App Bricks are in your catalogs."
      error={bricksQuery.error?.message}
      kind="app"
      kinds={kinds}
      pending={bricksQuery.isPending}
      onKindChange={onKindChange}
    >
      {(brick) =>
        brick?.kind === "group" ? (
          <NewGroupForm
            key={brick.source}
            brick={brick}
            error={
              install.variables?.brick === brick.source
                ? install.error?.message
                : undefined
            }
            pending={pending}
            relays={relays}
            onClose={onClose}
            onSubmit={install.mutate}
          />
        ) : (
          <NewAppForm
            tagField={tags.field}
            // Another Brick asks other things, of another source.
            key={brick?.source ?? ""}
            brick={brick}
            // What went wrong creating from another Brick isn't this one's.
            error={
              create.variables?.brick === brick?.source
                ? create.error?.message
                : undefined
            }
            pending={pending}
            relays={relays}
            onClose={onClose}
            onSubmit={create.mutate}
          />
        )
      }
    </OfferedBrickBrowser>
  )
})

/** What installing a group Brick asks. */
interface NewGroupValues {
  brick: string
  name: string
  relayId: string
  variables: Record<string, BrickVariableValue>
}

// A group Brick brings what its App needs, so it asks only what to call it,
// where it goes, and its own questions.
function NewGroupForm({
  brick,
  error,
  onClose,
  onSubmit,
  pending,
  relays,
}: {
  brick: Brick
  error: string | undefined
  onClose: () => void
  onSubmit: (values: NewGroupValues) => void
  pending: boolean
  relays: ReadonlyArray<BrickRelayOption>
}) {
  const [name, setName] = React.useState(brick.metadata.name)
  const [chosenRelayId, setRelayId] = React.useState<string | null>(null)
  const relayId = chosenRelayId ?? relays[0]?.id ?? ""
  const [variables, setVariables] = React.useState(() =>
    defaultBrickVariables(brick)
  )
  const { compatible, connected } = useBrickRelayReady(relays, relayId, brick)
  const installed = React.useMemo(
    () => groupBrickInstall(brick, withSecretsToCome(brick, variables)),
    [brick, variables]
  )
  const options = React.useMemo(() => editableBrickOptions(brick), [brick])
  const refused = "problem" in installed
  const published = React.useMemo(
    () =>
      "install" in installed
        ? installed.install.apps.flatMap((app) => app.ports ?? [])
        : noPorts,
    [installed]
  )
  const blocked =
    pending || !name.trim() || !relayId || !compatible || !connected || refused

  return (
    <BrickSetup
      brick={brick}
      options={options}
      error={error}
      onClose={onClose}
      submit={
        <Button disabled={blocked} type="submit">
          {pending ? <LoaderCircle className="animate-spin" /> : <Rocket />}
          Deploy
        </Button>
      }
      onSubmit={(event) => {
        event.preventDefault()
        if (blocked) return
        onSubmit({ brick: brick.source, name: name.trim(), relayId, variables })
      }}
    >
      <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
        <span>Name</span>
        <Input
          maxLength={120}
          disabled={pending}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>
      <div className="min-w-0 space-y-2">
        <BrickRelayField
          brick={brick}
          disabled={pending}
          relays={relays}
          value={relayId}
          onChange={setRelayId}
        />
      </div>
      <StorageFields
        relayId={relayId}
        brick={brick}
        pending={pending}
        variables={variables}
        setVariables={setVariables}
      />
      <BrickOptions
        fields={options}
        variables={variables}
        disabled={pending}
        setVariables={setVariables}
      />
      <PublishedPorts ports={published} />
    </BrickSetup>
  )
}

const noPorts: ReadonlyArray<AppBrickPublishedPort> = []

// What a Brick opens on the Relay itself, said before it is installed: a
// published port is reached directly, by anyone who can reach the Relay.
function PublishedPorts({
  ports,
}: {
  ports: ReadonlyArray<AppBrickPublishedPort>
}) {
  if (ports.length === 0) return null
  return (
    <p className="text-xs text-muted-foreground">
      Publishes on the Relay, outside its proxy:{" "}
      {ports
        .map(
          (port) => `${port.hostPort} → ${port.containerPort}/${port.protocol}`
        )
        .join(", ")}
    </p>
  )
}

function creatableRelays({
  relays,
}: {
  relays: ReadonlyArray<BrickRelayOption & { canCreate: boolean }>
}): ReadonlyArray<BrickRelayOption> {
  return relays.filter((relay) => relay.canCreate)
}

// Where a Brick that builds a file finds it.
const fileSources = [
  {
    description: "Builds a branch, and redeploys on push",
    id: "repository",
    label: "Repository",
  },
  {
    description: "Written on the App's page, then deployed",
    id: "written",
    label: "Written in Hearth",
  },
] as const
type FileSource = (typeof fileSources)[number]["id"]

const fileNames: Record<Exclude<AppBrickDeployType, "image">, string> = {
  compose: "Compose file",
  dockerfile: "Dockerfile",
}

// The image a Brick deploys with the answers given, or nothing for one that
// builds a file.
const deployedImage = (installed: ReturnType<typeof appBrickDeploy> | null) =>
  installed && "deploy" in installed && installed.deploy.type === "image"
    ? installed.deploy.image
    : ""

function NewAppForm({
  tagField,
  brick,
  error,
  onClose,
  onSubmit,
  pending,
  relays,
}: {
  tagField: (relayId: string) => React.ReactNode
  brick: Brick | null
  error: string | undefined
  onClose: () => void
  onSubmit: (values: NewAppValues) => void
  pending: boolean
  relays: ReadonlyArray<BrickRelayOption>
}) {
  const [name, setName] = React.useState("")
  const [alias, setAlias] = React.useState("")
  // The Relay chosen, and until one is, the first it can go on.
  const [chosenRelayId, setRelayId] = React.useState<string | null>(null)
  const relayId = chosenRelayId ?? relays[0]?.id ?? ""
  const [variables, setVariables] = React.useState(() =>
    brick ? defaultBrickVariables(brick) : {}
  )
  const [database, setDatabase] =
    React.useState<AppDatabaseDraft>(noAppDatabase)
  // Its Kiln file's databases chosen from those on its Relay; the rest are
  // made with it, and kept with it as a group unless that's turned off.
  const [kilnDatabases, setKilnDatabases] = React.useState<KilnDatabaseChoices>(
    {}
  )
  const [references, setReferences] = React.useState<
    NewAppValues["references"]
  >([])
  const [kilnVariables, setKilnVariables] = React.useState<
    NewAppValues["kilnVariables"]
  >([])
  const [kilnGroup, setKilnGroup] = React.useState(true)
  const chooseKilnDatabase = React.useCallback(
    (key: string, chosen: ChosenKilnDatabase | null) =>
      setKilnDatabases((current) => {
        const { [key]: _was, ...rest } = current
        return chosen ? { ...rest, [key]: chosen } : rest
      }),
    []
  )
  // What it deploys with these answers, or why it can't yet.
  const installed = React.useMemo(
    () =>
      brick ? appBrickDeploy(brick, withSecretsToCome(brick, variables)) : null,
    [brick, variables]
  )
  // The file a Brick builds from a source, which an image's doesn't, nor
  // one the Brick carries itself.
  const file =
    brick?.deploy &&
    brick.deploy.type !== "image" &&
    brick.deploy.path !== undefined
      ? brick.deploy
      : null
  const builds = file?.type ?? null
  const [fileSource, setFileSource] = React.useState<FileSource>("repository")
  const [repository, setRepository] = React.useState(() =>
    emptyGitHubSourceDraft(file?.type, file?.path)
  )
  const fromRepository = builds !== null && fileSource === "repository"
  const { compatible, connected } = useBrickRelayReady(relays, relayId, brick)
  // The Kiln file at the top of the branch chosen, if it has one.
  const kilnFile = useQuery({
    ...repositoryKilnFileQueryOptions(repository),
    enabled: fromRepository && githubSourceDraftChosen(repository),
  })
  const preview = fromRepository ? (kilnFile.data ?? null) : null
  const [kilnChoice, setKilnChoice] = React.useState<KilnFileChoice>("follow")
  // One that can't be used is only ever ignored.
  const choice =
    preview?.problem === null && preview.reads ? kilnChoice : "ignore"
  // Whether the App is to be made from it.
  const kiln = choice !== "ignore"
  const kilnFileDatabases = kiln ? (preview?.reads?.databases ?? []) : []
  const env =
    installed && "deploy" in installed ? installed.deploy.environment : {}
  const requests = kiln
    ? (preview?.reads?.references ?? [])
    : requestedFields(Object.entries(env))
  const inputs = [
    ...new Set(
      Object.values(env)
        .map(appVariableReference)
        .filter((v) => v !== undefined)
    ),
  ]
  const missingVariables = kiln
    ? (preview?.reads?.requiredVariables ?? []).filter(
        (name) => !kilnVariables.some((l) => l.name === name)
      )
    : inputs.filter((name) => !kilnVariables.some((v) => v.name === name))
  const blocked =
    (!!alias && !instanceAliasSchema.safeParse(alias).success) ||
    pending ||
    brick === null ||
    !name.trim() ||
    !relayId ||
    !compatible ||
    !connected ||
    // Until it's known whether the repository has a Kiln file to make it from.
    kilnFile.isLoading ||
    requests.some(
      (r) =>
        !references.some(
          (v) => r.name === v.name && v.alias === r.alias && v.field === r.field
        )
    ) ||
    missingVariables.length > 0 ||
    (!kiln &&
      (installed === null ||
        "problem" in installed ||
        (fromRepository && !githubSourceDraftReady(repository))))
  // Something goes out at once when its Brick has all it needs to deploy.
  const deploys = builds === null || fromRepository
  const options = React.useMemo(
    () => editableBrickOptions(kiln ? null : brick),
    [brick, kiln]
  )
  const image = deployedImage(installed)
  // The image its Brick comes with is one anyone can pull.
  const ownImage = React.useMemo(
    () =>
      brick
        ? deployedImage(
            appBrickDeploy(
              brick,
              withSecretsToCome(brick, defaultBrickVariables(brick))
            )
          )
        : "",
    [brick]
  )
  const logins = useRegistryLoginPicks({
    relayId,
    typedImage: image === ownImage ? "" : image,
  })

  return (
    <BrickSetup
      brick={brick}
      showDefaults={!kiln}
      options={options}
      error={error}
      onClose={onClose}
      submit={
        <Button disabled={blocked} type="submit">
          {pending ? (
            <LoaderCircle className="animate-spin" />
          ) : deploys ? (
            <Rocket />
          ) : (
            <Plus />
          )}
          {deploys ? "Deploy" : "Create"}
        </Button>
      }
      onSubmit={(event) => {
        event.preventDefault()
        // A dialog over this form's mustn't submit this one too.
        event.stopPropagation()
        if (blocked || !brick) return
        onSubmit({
          brick: brick.source,
          database,
          kilnDatabases: Object.fromEntries(
            kilnFileDatabases.flatMap(({ key }) => {
              const chosen = kilnDatabases[key]
              return chosen ? [[key, chosen.id]] : []
            })
          ),
          kilnFile: choice === "ignore" ? null : choice,
          kilnGroup,
          references,
          ...(alias && { alias }),
          kilnVariables,
          name: name.trim(),
          registryLogins: logins.ids,
          relayId,
          repository: fromRepository ? repository : null,
          variables,
        })
      }}
    >
      <div className="min-w-0 space-y-3">
        <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
          <span>Name</span>
          <Input
            maxLength={120}
            placeholder="Website"
            disabled={pending}
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <BrickRelayField
          brick={brick}
          disabled={pending}
          relays={relays}
          value={relayId}
          onChange={(next) => {
            setRelayId(next)
            // What's on one Relay, or allowed there, isn't on another.
            setDatabase(noAppDatabase)
            setKilnDatabases({})
            setReferences([])
            setKilnVariables([])
          }}
        />
      </div>
      <div className="min-w-0 space-y-3">
        {tagField(relayId)}
        <AliasInput
          value={alias}
          onChange={setAlias}
          disabled={pending}
          name={(kiln ? preview?.reads?.alias : brick?.alias) || name}
        />
        {/* An App made from its Kiln file starts with what the file sets,
          which its panel lists, its ports among them. */}
        {relayId && !kiln ? (
          <AppDatabaseFields
            appName={name.trim()}
            draft={database}
            relayId={relayId}
            onChange={setDatabase}
          />
        ) : null}
      </div>
      {/* Its Kiln file says its settings, in place of its Brick's answers. */}
      {brick && !kiln && (
        <StorageFields
          relayId={relayId}
          brick={brick}
          pending={pending}
          variables={variables}
          setVariables={setVariables}
        />
      )}
      <BrickOptions
        fields={options}
        variables={variables}
        disabled={pending}
        setVariables={setVariables}
      />
      <div
        className={cn(
          "min-w-0 space-y-3 empty:hidden",
          options.length !== 1 && "col-span-full"
        )}
      >
        {builds ? (
          <fieldset disabled={pending}>
            <legend className="mb-1.5 text-xs font-medium text-muted-foreground">
              {fileNames[builds]}
            </legend>
            <div className="grid grid-cols-2 gap-2">
              {fileSources.map((option) => (
                <button
                  key={option.id}
                  aria-pressed={fileSource === option.id}
                  className={cn(
                    "flex flex-col gap-0.5 rounded-lg border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    fileSource === option.id
                      ? "border-primary/60 bg-primary/10"
                      : "border-border/70 hover:bg-muted/40"
                  )}
                  type="button"
                  onClick={() => setFileSource(option.id)}
                >
                  <span className="text-[0.8125rem] font-medium">
                    {option.label}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {option.description}
                  </span>
                </button>
              ))}
            </div>
          </fieldset>
        ) : null}
        {fromRepository ? (
          <GitHubSourceFields
            draft={repository}
            fixedBuild
            fixedPath={kiln}
            onChange={(next) => {
              if (
                next.branch !== repository.branch ||
                next.repository !== repository.repository ||
                next.connectionId !== repository.connectionId
              ) {
                setKilnVariables([])
                setReferences([])
              }
              setRepository(next)
            }}
          >
            {preview ? (
              <AddAppKilnFile
                choice={choice}
                disabled={pending}
                preview={preview}
                onChoice={setKilnChoice}
              />
            ) : null}
          </GitHubSourceFields>
        ) : null}
        {requests.map((request) => (
          <ReferencePicker
            key={request.name}
            target={{ relayId }}
            request={request}
            selected={references.find((r) => r.name === request.name)?.sourceId}
            select={(source) =>
              setReferences((prev) => [
                ...prev.filter((r) => r.alias !== request.alias),
                ...requests
                  .filter((r) => r.alias === request.alias)
                  .map((r) => ({ ...r, sourceId: source.id })),
              ])
            }
          />
        ))}
        {relayId && (kiln || inputs.length > 0) ? (
          <InitialVariables
            missing={missingVariables}
            links={kilnVariables}
            onChange={setKilnVariables}
          />
        ) : null}
        {relayId && kilnFileDatabases.length > 0 ? (
          <AddAppKilnDatabases
            appName={name.trim()}
            chosen={kilnDatabases}
            databases={kilnFileDatabases}
            disabled={pending}
            group={kilnGroup}
            relayId={relayId}
            onChoose={chooseKilnDatabase}
            onGroup={setKilnGroup}
          />
        ) : null}
        {brick && relayId ? (
          <RegistryLoginField
            disabled={pending}
            image={image}
            picks={logins}
            relayId={relayId}
          />
        ) : null}
        <PublishedPorts
          ports={
            !kiln && installed && "deploy" in installed
              ? (installed.deploy.ports ?? noPorts)
              : noPorts
          }
        />
      </div>
    </BrickSetup>
  )
}

function StorageFields({
  relayId,
  brick,
  pending,
  variables,
  setVariables,
}: {
  relayId: string
  brick: Brick
  pending: boolean
  variables: Record<string, BrickVariableValue>
  setVariables: React.Dispatch<
    React.SetStateAction<Record<string, BrickVariableValue>>
  >
}) {
  const storage = brickInputs(brick).filter(
    (input) => input.destination && !(input.type === "secret" && input.generate)
  )
  if (!storage.length) return null
  return (
    <div className="col-span-full min-w-0">
      <GatewayFields
        relayId={relayId}
        inputs={storage}
        variables={variables}
        disabled={pending}
        onChange={(answers) =>
          setVariables((current) => ({ ...current, ...answers }))
        }
      />
    </div>
  )
}
