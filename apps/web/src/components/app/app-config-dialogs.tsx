import {
  environmentSuggestions,
  availableVariable,
} from "@/lib/environment-suggestions"
import {
  sourceField,
  type RequestedField,
  type EnvironmentEdits,
} from "@/lib/shared-values"
import {
  AliasInput,
  useAliasDraft,
  useInstanceAlias,
} from "@/components/instance-alias"
import { ReferencePicker } from "@/components/reference-picker"
import { library } from "@/components/value-source"
import { ValuePicker } from "@/components/shared-values"
import * as React from "react"
import {
  environmentDocument,
  syncBindings,
  type EnvironmentLinks,
} from "@/lib/environment-document"
import {
  EnvironmentRows,
  EnvironmentView,
} from "@/components/app/environment-rows"
import {
  appEnvironmentUnreadLine,
  appEnvironmentVariables,
} from "@workspace/contracts/app-environment"
import type { BrickInputValue } from "@workspace/contracts/brick-recipe"
import { sharedValuesKey } from "@/components/value-source"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import { appFileRootId } from "@workspace/contracts/app-keys"
import type { AppSourceType } from "@workspace/contracts/app-sources"
import type { AppConfig } from "@workspace/contracts"
import { imageRegistry } from "@workspace/contracts/registry-logins"
import type { HealthCheck } from "@workspace/contracts/health-check"
import { LoaderCircle, Rocket } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"
import type { SyntaxCodeEditorHandle } from "@/components/syntax-code-editor"

import {
  showAppOperationError,
  sourceTypeLabels,
  type App,
} from "@/components/app/app-presentation"
import { CodeDocumentPanel } from "@/components/code-document-panel"
import { recoverPromise } from "@/effect/promise"
import { environmentWrapPreference } from "@/lib/environment-wrap-preference"
import { instanceInventoryScope } from "@/lib/instance-inventory"
import {
  GitHubSourceFields,
  githubSourceDraftReady,
  emptyGitHubSourceDraft,
  type GitHubSourceDraft,
} from "@/components/app/app-github-source-fields"
import {
  RegistryLoginField,
  useRegistryLoginPicks,
} from "@/components/registries/registry-login-field"
import {
  appConfigQueryOptions,
  appDeploymentSummaryQueryOptions,
  appRegistryLoginsQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import { saveAppGitHubSource } from "@/server/app-deployments"
import { deployInstanceAgain } from "@/lib/instance-actions"
import type { AppMountChange } from "@/lib/app-mount-changes"
import {
  updateAppBrickSettings,
  updateAppConfig,
  updateAppMounts,
} from "@/server/apps"

// Dialogs that change what an app runs. Each saves only its own fields, then
// deploys when asked; changes otherwise apply on the next deploy.

export type EditableAppConfig = AppConfig

/** The fields to change. A service's health check changes on its own. */
type AppConfigChange = Omit<
  Partial<EditableAppConfig>,
  "serviceHealthchecks"
> & {
  serviceHealthchecks?: Record<string, HealthCheck | null>
}
export type SaveNext = "deploy" | "stay"

/** Saving the repository failed after the rest of the change was saved. */
class RepositoryNotSavedError extends Error {}

export function useAppConfigSave(
  app: Pick<App, "id" | "permissions" | "relayId">
) {
  const saved = useAfterAppSave(app)
  return useMutation({
    mutationFn: async ({
      config,
      environmentEdits,
      github,
      next,
      registryLogins,
    }: {
      config: AppConfigChange
      environmentEdits?: EnvironmentEdits | undefined
      /** Makes this repository the app's source, deploying it if asked. */
      github?: GitHubSourceDraft | undefined
      next: SaveNext
      /** The registry logins it's to use, saved with `config`. */
      registryLogins?: string[] | undefined
    }) => {
      const result = await updateAppConfig({
        data: {
          appId: app.id,
          config,
          relayId: app.relayId,
          environmentEdits,
          registryLogins,
        },
      })
      if (github) {
        const saved = await recoverPromise(
          () =>
            saveAppGitHubSource({
              data: {
                ...github,
                appId: app.id,
                deploy: next === "deploy",
                path: github.path.trim(),
                relayId: app.relayId,
              },
            }),
          (cause) => {
            throw new RepositoryNotSavedError(
              cause instanceof Error ? cause.message : String(cause)
            )
          }
        )
        return { config: saved.config, next }
      }
      if (next === "deploy") await deployAgain(app)
      return { config: result.config, next }
    },
    onSuccess: async ({ config, next }, { github, config: changed }) => {
      // Another repository's file, though its branch and path are the same.
      if (github) {
        void saved.queryClient.invalidateQueries({
          queryKey: ["app-github-source-file", app.relayId, app.id],
        })
      }
      await saved.after({ config: () => config, mounts: false, next })
      if (changed.environment !== undefined) {
        void saved.queryClient.invalidateQueries({ queryKey: sharedValuesKey })
        void saved.queryClient.invalidateQueries({
          queryKey: queryKeys.apps.config(app.relayId, app.id),
        })
      }
    },
    onError: (error) => {
      if (!(error instanceof RepositoryNotSavedError)) {
        showAppOperationError("Could not save", error)
        return
      }
      showAppOperationError(
        "Your other changes were saved, but the repository may not be",
        error
      )
      for (const queryKey of [
        queryKeys.apps.config(app.relayId, app.id),
        queryKeys.appDeployments.summary(app.relayId, app.id),
      ]) {
        void saved.queryClient.invalidateQueries({ queryKey })
      }
    },
    onSettled: (_saved, _error, { registryLogins }) => {
      if (registryLogins) {
        void saved.queryClient.invalidateQueries({
          queryKey: queryKeys.registryLogins.all,
        })
      }
    },
  })
}

/**
 * Saves changes to what the app mounts, a mount at a time
 * (`AppMountChange`), then deploys when asked.
 */
export function useAppMountsSave(
  app: Pick<App, "id" | "permissions" | "relayId">
) {
  const saved = useAfterAppSave(app)
  return useMutation({
    mutationFn: async ({
      changes,
      next,
    }: {
      changes: ReadonlyArray<AppMountChange>
      next: SaveNext
    }) => {
      const result = await updateAppMounts({
        data: { appId: app.id, changes: [...changes], relayId: app.relayId },
      })
      const deployed = next === "deploy" ? await deployFailure(app) : null
      return {
        deployError: deployed,
        mounts: result.mounts,
        next: deployed ? ("stay" as const) : next,
      }
    },
    onSuccess: async ({ deployError, mounts, next }) => {
      await saved.after({
        config: (current) => ({ ...current, mounts }),
        mounts: true,
        next,
        quiet: deployError !== null,
      })
      if (deployError) {
        showAppOperationError("Saved, but could not deploy", deployError)
      }
    },
    onError: (error) => showAppOperationError("Could not save", error),
  })
}

/**
 * Saves answers of the Brick the app follows, by input, then deploys when
 * asked.
 */
export function useAppBrickSettingsSave(
  app: Pick<App, "id" | "permissions" | "relayId">
) {
  const saved = useAfterAppSave(app)
  return useMutation({
    mutationFn: async ({
      next,
      settings,
    }: {
      next: SaveNext
      settings: Readonly<Record<string, BrickInputValue>>
    }) => {
      const { config } = await updateAppBrickSettings({
        data: { appId: app.id, relayId: app.relayId, settings },
      })
      const deployError = next === "deploy" ? await deployFailure(app) : null
      return { config, deployError, next: deployError ? "stay" : next } as const
    },
    onSuccess: async ({ config, deployError, next }) => {
      void saved.queryClient.invalidateQueries({
        queryKey: queryKeys.apps.brickSettings(app.relayId, app.id),
      })
      await saved.after({
        config: () => config,
        mounts: false,
        next,
        quiet: deployError !== null,
      })
      if (deployError) {
        showAppOperationError("Saved, but could not deploy", deployError)
      }
    },
    onError: (error) => showAppOperationError("Could not save", error),
  })
}

const deployAgain = (app: Pick<App, "id" | "relayId">) =>
  deployInstanceAgain({ id: app.id, kind: "app", relayId: app.relayId })

// Why the deploy asked for after a save couldn't be, or null. A deploy that
// fails leaves the change saved, so the dialog closes on what was saved
// rather than offering a change made already.
const deployFailure = (app: Pick<App, "id" | "relayId">) =>
  recoverPromise(
    () => deployAgain(app).then(() => null),
    (error) => (error instanceof Error ? error : new Error(String(error)))
  )

// What every save of the app does once it's saved: what's cached follows
// it, and a deploy asked for is followed as it happens.
function useAfterAppSave(app: Pick<App, "id" | "permissions" | "relayId">) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const after = async ({
    config,
    mounts,
    next,
    quiet = false,
  }: {
    config: (current: EditableAppConfig) => EditableAppConfig
    /** Whether what it mounts changed. */
    mounts: boolean
    next: SaveNext
    /** Whether the caller says how it went instead. */
    quiet?: boolean
  }) => {
    // First, so a volume just added is known before a row shows it.
    if (mounts) {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.appVolumes(app.relayId, app.id),
      })
    }
    // The rest of what's cached stays: the Brick it follows, and what that
    // holds, are read from here.
    queryClient.setQueryData(
      appConfigQueryOptions(app.relayId, app.id).queryKey,
      (current) => current && { ...current, config: config(current.config) }
    )
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: instanceInventoryScope({
          kind: "app",
          relayId: app.relayId,
          id: app.id,
        }),
      }),
      // Its rail shows the repository only while GitHub is its source.
      queryClient.invalidateQueries({
        queryKey: queryKeys.appDeployments.summary(app.relayId, app.id),
      }),
    ])
    if (next === "deploy") {
      // It runs once any deployment running ends.
      showToast({ message: "Saved, deploy queued", type: "success" })
    }
    // Follow the deployment as it happens.
    if (next === "deploy" && app.permissions.includes("instance.logs.read")) {
      await navigate({
        params: { appId: app.id },
        search: { stream: "deployment" },
        to: "/app/$appId/logs",
      })
      return
    }
    if (next !== "deploy" && !quiet) {
      showToast({ message: "Saved", type: "success" })
    }
  }
  return { after, queryClient }
}

export const appDocuments = {
  compose: {
    hint: "Services reach each other by name. A named volume the file declares is kept on a Kiln volume; anything else a container writes is lost on the next deploy.",
    noun: "Compose file",
    path: "compose.yaml",
    placeholder:
      "services:\n  web:\n    image: nginx:latest\n    ports:\n      - 8080:80",
  },
  dockerfile: {
    hint: "Built on the Relay with the app’s files as its context, so COPY can use anything uploaded to Files.",
    noun: "Dockerfile",
    path: "Dockerfile",
    placeholder:
      'FROM node:24-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]',
  },
  environment: {
    hint: "KEY=VALUE lines, passed to the containers, and to a Compose file as ${KEY}.",
    noun: "environment",
    path: ".env",
    placeholder: "DATABASE_URL=postgres://…\nNODE_ENV=production",
    wrapPreference: environmentWrapPreference,
  },
} as const

export type AppDocumentKind = keyof typeof appDocuments

// A Dockerfile, Compose file, or the environment, read or edited in the
// code dialog a Brick recipe opens in.
export function AppDocumentDialog({
  kind,
  environmentLinks,
  ...props
}: {
  app: Pick<App, "containers" | "id" | "permissions" | "relayId">
  canManage: boolean
  deploying: boolean
  // Where the cursor opens, such as at a volume's definition.
  cursorAt?: number | undefined
  // A line above the document, such as what of it isn't the person's.
  notice?: React.ReactNode
  onOpenChange: (open: boolean) => void
  saved: string
} & (
  | { kind: "environment"; environmentLinks: EnvironmentLinks }
  | { kind: Exclude<AppDocumentKind, "environment">; environmentLinks?: never }
)) {
  return (
    <AppCodeDialog
      {...props}
      environmentLinks={environmentLinks}
      saveAs={{ config: (draft) => ({ [kind]: draft }) }}
      document={appDocuments[kind]}
    />
  )
}

// Any text the app's config keeps, read or edited in the code dialog, and
// saved as `saveAs` places it: into the config, or as a change to a mount.
export function AppCodeDialog({
  app,
  canManage,
  saveAs,
  deploying,
  environmentLinks,
  document,
  cursorAt,
  notice,
  onOpenChange,
  saved,
}: {
  app: Pick<App, "containers" | "id" | "permissions" | "relayId">
  canManage: boolean
  environmentLinks?: EnvironmentLinks | undefined
  saveAs:
    | { config: (draft: string) => Partial<EditableAppConfig> }
    | { mounts: (draft: string) => ReadonlyArray<AppMountChange> }
  deploying: boolean
  cursorAt?: number | undefined
  notice?: React.ReactNode
  document: {
    hint: string
    noun: string
    path: string
    placeholder: string
    wrapPreference?: React.ComponentProps<
      typeof CodeDocumentPanel
    >["wrapPreference"]
  }
  onOpenChange: (open: boolean) => void
  saved: string
}) {
  const editorRef = React.useRef<SyntaxCodeEditorHandle>(null)
  const [initial] = React.useState(saved)
  const environment = React.useMemo(
    () => environmentLinks && environmentDocument(initial, environmentLinks),
    [initial, environmentLinks]
  )
  const { data: values, isPending: loadingValues } = useQuery({
    ...library,
    enabled: !!environmentLinks && (canManage || !!environmentLinks.length),
  })
  const suggestions = React.useMemo(
    () =>
      environmentLinks && canManage
        ? environmentSuggestions(
            { id: app.id, relayId: app.relayId },
            values?.sources ?? [],
            values?.links ?? [],
            values?.personalAppIds
          )
        : undefined,
    [environmentLinks, canManage, app.id, app.relayId, values]
  )
  const original = environment?.text ?? saved
  const [edit, setEdit] = React.useState({
    draft: original,
    links: environmentLinks,
  })
  if (environmentLinks && edit.links && edit.links !== environmentLinks) {
    setEdit({
      draft: syncBindings(edit.draft, edit.links, environmentLinks),
      links: environmentLinks,
    })
  }
  const { draft } = edit
  const setDraft = React.useCallback((next: React.SetStateAction<string>) => {
    setEdit((current) => ({
      ...current,
      draft: typeof next === "function" ? next(current.draft) : next,
    }))
  }, [])
  const [standard, setStandard] = React.useState(true)
  const [request, resolve] = React.useState<{
    field: RequestedField
    next: SaveNext
    approved: EnvironmentEdits["approve"]
  }>()
  const saveConfig = useAppConfigSave(app)
  const saveMounts = useAppMountsSave(app)
  const submit = async (
    next: SaveNext,
    approved: EnvironmentEdits["approve"] = []
  ) => {
    let environmentEdits: EnvironmentEdits | undefined
    if (environment) {
      const entries = appEnvironmentVariables(draft)
      const missing = environment.missing(entries, approved)
      if (
        missing &&
        (missing.alias !== "var" ||
          values?.sources.some(
            (s) =>
              availableVariable(s, app.id, values.personalAppIds) &&
              s.label === missing.name
          ))
      ) {
        resolve({ field: missing, next, approved })
        return
      }
      const line = appEnvironmentUnreadLine(draft)
      const problem = line
        ? "Check line " + line + " in Developer."
        : environment.problem(draft, approved)
      const release = environment.releases(entries)
      if (release.length || approved.length)
        environmentEdits = { release, approve: approved }
      if (problem) {
        showToast({ type: "error", message: problem })
        return
      }
    }
    // The mutation reports failures; the dialog stays open for them.
    const done = await recoverPromise(
      () =>
        ("mounts" in saveAs
          ? saveMounts.mutateAsync({ changes: saveAs.mounts(draft), next })
          : saveConfig.mutateAsync({
              config: saveAs.config(
                environment?.restore(draft, approved) ?? draft
              ),
              environmentEdits,
              next,
            })
        ).then(() => true),
      () => false
    )
    if (done) onOpenChange(false)
  }
  const pending = saveConfig.isPending
    ? saveConfig.variables.next
    : saveMounts.isPending
      ? saveMounts.variables.next
      : null

  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (
          !open &&
          event.reason === "escape-key" &&
          editorRef.current?.dismissSuggestions()
        ) {
          event.cancel()
          return
        }
        onOpenChange(open)
      }}
    >
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-6xl">
        <DialogHeader className="sr-only">
          <DialogTitle>{document.path}</DialogTitle>
          <DialogDescription>{document.hint}</DialogDescription>
        </DialogHeader>
        {request ? (
          <ApproveReference
            target={app}
            key={request.field.name}
            request={request.field}
            approve={(grant) => {
              resolve(undefined)
              void submit(request.next, [...request.approved, grant])
            }}
            close={() => resolve(undefined)}
          />
        ) : null}
        <CodeDocumentPanel
          className="h-[min(84dvh,52rem)] min-h-0"
          footer={
            canManage ? (
              <>
                {environment ? (
                  <span className="type-meta mr-auto hidden items-center gap-1 text-muted-foreground sm:flex">
                    Select a value for suggestions
                  </span>
                ) : null}
                <Button
                  disabled={pending !== null || draft === original}
                  size="sm"
                  type="button"
                  variant="outline"
                  onClick={() => void submit("stay")}
                >
                  {pending === "stay" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  Save
                </Button>
                <Button
                  disabled={pending !== null || deploying}
                  size="sm"
                  type="button"
                  onClick={() => void submit("deploy")}
                >
                  {pending === "deploy" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Rocket />
                  )}
                  {app.containers.length > 0
                    ? "Save and redeploy"
                    : "Save and deploy"}
                </Button>
              </>
            ) : null
          }
          content={draft}
          viewControl={
            environment ? (
              <EnvironmentView standard={standard} change={setStandard} />
            ) : null
          }
          alternateView={
            environment && standard ? (
              <EnvironmentRows
                app={app}
                draft={draft}
                change={setDraft}
                data={values}
                isPending={loadingValues}
                suggestions={suggestions ?? []}
                source={environment.source}
                canManage={canManage}
              />
            ) : null
          }
          edit={
            canManage
              ? {
                  original,
                  suggestions,
                  placeholder: document.placeholder,
                  onChange: setDraft,
                }
              : undefined
          }
          cursorAt={cursorAt}
          languagePath={document.path}
          notice={notice}
          editorRef={editorRef}
          editorActions={
            canManage ? (
              <ValuePicker
                target={
                  environment
                    ? app
                    : { id: appFileRootId(app.id), relayId: app.relayId }
                }
                environment={environment ? draft : undefined}
                standard={!!environment && standard}
                editorRef={editorRef}
              />
            ) : null
          }
          noun={document.noun}
          title={document.path}
          wrapPreference={document.wrapPreference}
        />
      </DialogContent>
    </Dialog>
  )
}

const sourceTypes: ReadonlyArray<AppSourceType> = [
  "github",
  "image",
  "dockerfile",
  "compose",
]

const sourceTypeDetails: Record<AppSourceType, string> = {
  compose: "Services from a Compose file",
  dockerfile: "Built on the Relay",
  github: "Built from a repository",
  image: "Pulled from a registry",
}

type SourceDraft = Pick<EditableAppConfig, "command" | "image" | "sourceType">

// What the app deploys from, and how a single container starts. Every
// source is kept, so switching between them loses nothing.
export function AppSourceDialog({
  app,
  deploying,
  onOpenChange,
  saved,
}: {
  app: Pick<App, "id" | "name" | "permissions" | "relayId">
  deploying: boolean
  onOpenChange: (open: boolean) => void
  saved: EditableAppConfig
}) {
  const initial = React.useMemo<SourceDraft>(
    () => ({
      command: saved.command,
      image: saved.image,
      sourceType: saved.sourceType,
    }),
    [saved]
  )
  const [draft, setDraft] = React.useState(initial)
  const summary = useQuery(
    appDeploymentSummaryQueryOptions(app.relayId, app.id)
  )
  const savedGitHub = React.useMemo<GitHubSourceDraft | null>(() => {
    const source = summary.data?.savedSource
    return source
      ? {
          autoDeploy: source.autoDeploy,
          branch: source.branch,
          build: source.build,
          connectionId: source.connectionId ?? "",
          path: source.path,
          repository: source.repository,
        }
      : null
  }, [summary.data?.savedSource])
  const [github, setGitHub] = React.useState<GitHubSourceDraft | null>(null)
  const githubDraft = github ?? savedGitHub ?? emptyGitHubSourceDraft()
  const save = useAppConfigSave(app)
  const { alias: savedAlias, canRename } = useInstanceAlias(app.id, app.name)
  const alias = useAliasDraft(app.id, savedAlias)
  const [pending, setPending] = React.useState<SaveNext | null>(null)
  const sourceChanged =
    draft.command !== initial.command ||
    draft.image !== initial.image ||
    draft.sourceType !== initial.sourceType ||
    (draft.sourceType === "github" && github !== null)
  const update = <K extends keyof SourceDraft>(key: K, value: SourceDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }))
  const deploysImage = draft.sourceType === "image" ? draft.image : ""
  const { data: savedLogins } = useQuery(
    appRegistryLoginsQueryOptions(app.relayId, app.id)
  )
  const logins = useRegistryLoginPicks({
    relayId: app.relayId,
    saved: savedLogins,
    // Another tag of the same image asks for no login it hasn't been given.
    typedImage:
      initial.sourceType === "image" &&
      imageRegistry(deploysImage) === imageRegistry(initial.image)
        ? ""
        : deploysImage,
  })
  const aliasChanged = canRename && alias.changed
  const validAlias = !aliasChanged || alias.valid
  const sourceReady =
    draft.sourceType !== "github" || githubSourceDraftReady(githubDraft)
  // What's picked is saved only once those it uses are known, so until then
  // it's never deployed without a login shown here.
  const loginsKnown = savedLogins !== undefined || logins.ids.length === 0
  const ready = pending === null && validAlias && loginsKnown
  const canSave =
    ready && (sourceChanged ? sourceReady : aliasChanged || logins.changed)
  const canDeploy = ready && sourceReady && !deploying
  const submit = async (next: SaveNext) => {
    if (!(next === "stay" ? canSave : canDeploy)) return
    setPending(next)
    const { sourceType, ...rest } = draft
    // Saving the repository makes GitHub the source. It's saved only when
    // it changes, since that needs its source's owner.
    const saveRepository =
      sourceType === "github" &&
      (github !== null || initial.sourceType !== "github")
    // The alias belongs to Hearth. An alias-only edit never writes the
    // Relay's source config or requires a GitHub connection.
    const writeSource = sourceChanged || next === "deploy"
    const write = writeSource || logins.changed
    let renamed = false
    const done = await recoverPromise(
      async () => {
        if (aliasChanged) {
          await alias.save.mutateAsync()
          renamed = true
        }
        if (write) {
          const repository = writeSource && saveRepository
          await save.mutateAsync({
            config: !writeSource ? {} : repository ? rest : draft,
            github: repository ? githubDraft : undefined,
            next,
            registryLogins: logins.changed ? logins.ids : undefined,
          })
        }
        return true
      },
      () => false
    )
    // A source error leaves the dialog open with the alias already saved.
    if (renamed && (!write || !done))
      showToast({ type: "success", message: "Alias updated" })
    if (done) onOpenChange(false)
    else setPending(null)
  }
  const singleContainer =
    draft.sourceType === "github"
      ? githubDraft.build === "dockerfile"
      : draft.sourceType !== "compose"
  const document =
    draft.sourceType === "image" || draft.sourceType === "github"
      ? null
      : appDocuments[draft.sourceType]

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Configure App</DialogTitle>
          <DialogDescription>
            Source changes apply on the next deploy.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            void submit("stay")
          }}
        >
          <div
            role="radiogroup"
            aria-label="Source"
            className="grid grid-cols-2 gap-2 sm:grid-cols-4"
          >
            {sourceTypes.map((type) => (
              <button
                key={type}
                role="radio"
                aria-checked={draft.sourceType === type}
                type="button"
                className={cn(
                  "flex flex-col gap-0.5 border px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  draft.sourceType === type
                    ? "border-primary/60 bg-primary/10"
                    : "hover:bg-muted/40"
                )}
                onClick={() => update("sourceType", type)}
              >
                <span className="text-[0.8125rem] font-medium">
                  {sourceTypeLabels[type]}
                </span>
                <span className="text-xs text-muted-foreground">
                  {sourceTypeDetails[type]}
                </span>
              </button>
            ))}
          </div>
          {draft.sourceType === "image" ? (
            <SourceField
              hint="Pulled on every deploy from Docker Hub or any registry the Relay can reach."
              label="Image and tag"
            >
              <Input
                autoFocus
                className="font-mono"
                placeholder="nginx:latest"
                spellCheck={false}
                value={draft.image}
                onChange={(event) => update("image", event.currentTarget.value)}
              />
            </SourceField>
          ) : draft.sourceType === "github" ? (
            // Opens on the saved repository, once it's known.
            summary.isPending ? (
              <div className="grid h-24 place-items-center">
                <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <GitHubSourceFields draft={githubDraft} onChange={setGitHub} />
            )
          ) : document ? (
            <p className="border border-dashed px-3 py-2.5 text-xs text-muted-foreground">
              {document.hint} Edit the {document.noun} from the Source section.
            </p>
          ) : null}
          <RegistryLoginField
            disabled={pending !== null || savedLogins === undefined}
            image={deploysImage}
            labelClassName="type-technical-label mb-2 block text-muted-foreground"
            picks={logins}
            relayId={app.relayId}
          />
          {singleContainer ? (
            <SourceField label="Start command">
              <Input
                className="font-mono"
                placeholder="Image default"
                spellCheck={false}
                value={draft.command}
                onChange={(event) =>
                  update("command", event.currentTarget.value)
                }
              />
            </SourceField>
          ) : null}
          {canRename ? (
            <AliasInput
              instanceId={app.id}
              labelClassName="type-technical-label block"
              name={app.name}
              value={alias.alias}
              onChange={alias.set}
              disabled={pending !== null}
            />
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button disabled={!canSave} type="submit" variant="outline">
              {pending === "stay" ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Save
            </Button>
            <Button
              disabled={!canDeploy}
              type="button"
              onClick={() => void submit("deploy")}
            >
              {pending === "deploy" ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <Rocket />
              )}
              Save and deploy
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function SourceField({
  children,
  hint,
  label,
}: {
  children: React.ReactNode
  hint?: string
  label: string
}) {
  return (
    <label className="block">
      <span className="type-technical-label mb-2 block text-muted-foreground">
        {label}
      </span>
      {children}
      {hint ? (
        <span className="type-meta mt-2 block text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </label>
  )
}

function ApproveReference({
  approve,
  request,
  target,
  close,
}: {
  approve: (grant: EnvironmentEdits["approve"][number]) => void
  request: RequestedField
  target: { id: string; relayId: string }
  close: () => void
}) {
  const { data } = useQuery(library)
  const [selected, select] = React.useState<string>()
  const pinned = data?.links.find(
    (l) => l.appId === target.id && l.alias === request.alias
  )?.sourceId
  const candidate = data?.sources.find((s) => s.id === selected)
  const field = candidate && sourceField(candidate, request.field)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Choose a source</DialogTitle>
          <DialogDescription>
            This App will receive the selected value on every deploy.
          </DialogDescription>
        </DialogHeader>
        <ReferencePicker
          target={target}
          request={request}
          selected={selected}
          pinned={pinned}
          select={(s) => select(s.id)}
        />
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            disabled={!candidate || !field}
            onClick={() => {
              if (field && candidate)
                approve({
                  alias: request.alias === "var" ? undefined : request.alias,
                  name: request.name,
                  source: { id: candidate.id, field },
                })
            }}
          >
            Confirm source
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
