import * as React from "react"
import { appEnvironmentVariables } from "@workspace/contracts/app-environment"
import { useQuery } from "@tanstack/react-query"
import { Link, useNavigate } from "@tanstack/react-router"
import {
  Archive,
  ArrowRightLeft,
  GitCommitHorizontal,
  History,
  KeyRound,
  Rocket,
  ScrollText,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { cn } from "@workspace/ui/lib/utils"

import type { EnvironmentLinks } from "@/lib/environment-document"
import { AppDocumentDialog } from "@/components/app/app-config-dialogs"
import {
  InstanceUpdatesStatus,
  type InstanceUpdates,
  type UpdatedInstance,
} from "@/components/instance-updates"
import { InfoRailSecurityLink } from "@/components/resource-security-link"
import { ResourceNotificationsCard } from "@/components/resource-notifications-card"
import { resourceNotificationKinds } from "@/lib/notification-preferences"
import type { NotificationKind } from "@/lib/notifications"
import {
  deploymentStatusPresentation,
  shortCommit,
} from "@/components/app/app-deployment-presentation"
import {
  appContainers,
  appRelayAvailable,
  sourceTypeLabels,
  type App,
} from "@/components/app/app-presentation"
import { GitHubMark } from "@/components/github-mark"
import {
  InfoFact,
  InfoRailButton,
  InfoRailCard,
  InfoRailGroup,
  InfoRailLink,
  InfoRailRow,
} from "@/components/info-page"
import { InstanceGroupRailCard } from "@/components/instance-groups/group-rail-card"
import { DatabaseKindIcon } from "@/components/instance-kind-icon"
import { AppUptimeCard } from "@/components/monitoring/app-uptime-card"
import { OwnerCard } from "@/components/owner-card"
import { RelativeTime } from "@/components/relative-time"
import {
  InfoRailActivityLink,
  InfoRailRelayLink,
} from "@/components/resource-info-rail"
import { StatusIndicator } from "@/components/status-indicator"
import { warmSyntaxCodeEditorModule } from "@/lib/syntax-editor-module-preload"
import {
  accessCapabilitiesQueryOptions,
  appConfigQueryOptions,
  appDeploymentSummaryQueryOptions,
  appOwnerQueryOptions,
  logDrainQueryOptions,
} from "@/lib/query-options"

// What the app is at a glance: the Relay it runs on, the databases it
// reaches, and its environment, who owns it, and its deployment. Its name and status are in the
// header.
export function AppInfoRail({ app }: { app: App }) {
  const databases = app.savedDatabaseIds.length
  const groupInstance = React.useMemo(
    () => ({
      id: app.id,
      kind: "app" as const,
      name: app.name,
      relayId: app.relayId,
    }),
    [app.id, app.name, app.relayId]
  )
  const notificationResource = React.useMemo(
    () => ({
      id: app.id,
      name: app.name,
      relayId: app.relayId,
      type: "app" as const,
    }),
    [app.id, app.name, app.relayId]
  )
  return (
    <>
      <InfoRailGroup card>
        <InfoRailRelayLink name={app.relayName} relayId={app.relayId} />
        <InfoRailLink
          to="/app/$appId/network"
          params={{ appId: app.id }}
          leading={<DatabaseKindIcon />}
          detail={
            <span
              className="tabular-nums"
              title={
                databases === 1
                  ? "1 database connected"
                  : `${databases} databases connected`
              }
            >
              {databases}
            </span>
          }
        >
          Databases
        </InfoRailLink>
        <InfoRailActivityLink resource={groupInstance} />
        {app.permissions.includes("app.read") ? (
          <InfoRailLink
            to="/backups/runs"
            search={{ kind: "app", relay: app.relayId, server: app.id }}
            leading={<Archive />}
          >
            Backups
          </InfoRailLink>
        ) : null}
        <InfoRailSecurityLink
          relayId={app.relayId}
          resourceId={app.id}
          resourceType="app"
        />
        <AppEnvironmentRow app={app} />
        <AppLogDrainRow appId={app.id} relayId={app.relayId} />
      </InfoRailGroup>
      <InstanceGroupRailCard
        canGroup={app.permissions.includes("app.manage")}
        instance={groupInstance}
      />
      <AppOwner appId={app.id} relayId={app.relayId} />
      <AppUptimeCard appId={app.id} />
      <AppDeploymentCard app={app} />
      <ResourceNotificationsCard
        kinds={
          app.permissions.includes("app.manage")
            ? resourceNotificationKinds.app
            : app.permissions.includes("app.read")
              ? readerNotificationKinds
              : noNotificationKinds
        }
        resource={notificationResource}
      />
    </>
  )
}

// On an App from one of Kiln's Bricks that take logs, the way to send the
// installation's there, for those who decide where they go.
const AppLogDrainRow = React.memo(function AppLogDrainRow({
  appId,
  relayId,
}: {
  appId: string
  relayId: string
}) {
  const { data: takesLogs = false } = useQuery({
    ...appConfigQueryOptions(relayId, appId),
    select: appTakesLogs,
  })
  const { data: platformAdmin = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    enabled: takesLogs,
    select: selectPlatformAdmin,
  })
  const { data: drain } = useQuery({
    ...logDrainQueryOptions(),
    enabled: takesLogs && platformAdmin,
  })
  if (!takesLogs || !platformAdmin || !drain) return null
  const inUse = drain.app?.id === appId
  return (
    <InfoRailLink
      to="/kiln/settings"
      search={inUse ? {} : { logDrain: appId }}
      leading={<ScrollText />}
      detail={
        <span className="font-normal text-muted-foreground">
          {inUse ? "In use" : "Send logs here"}
        </span>
      }
    >
      Log drain
    </InfoRailLink>
  )
})

const appTakesLogs = ({ brick }: { brick: { takesLogs: boolean } | null }) =>
  brick?.takesLogs === true

const selectPlatformAdmin = (capabilities: { isPlatformAdmin: boolean }) =>
  capabilities.isPlatformAdmin

const noNotificationKinds: ReadonlyArray<NotificationKind> = []
// Its deployments, updates and vulnerabilities are for those who manage it.
const readerNotificationKinds: ReadonlyArray<NotificationKind> = [
  "instance.unhealthy",
  "instance.unreachable",
  "instance.backup-failed",
]

// The app's variables, counted, opening the .env editor. Only those who
// manage the app get its environment at all.
const AppEnvironmentRow = React.memo(function AppEnvironmentRow({
  app,
}: {
  app: App
}) {
  const [open, setOpen] = React.useState(false)
  const { data } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: environmentSummary,
  })
  const leading = <KeyRound />
  if (!data || data.hidden) {
    return (
      <InfoRailRow
        leading={leading}
        detail={
          <span className="font-normal text-muted-foreground">
            {data ? "Hidden" : "…"}
          </span>
        }
      >
        Environment
      </InfoRailRow>
    )
  }
  return (
    <>
      <InfoRailButton
        leading={leading}
        detail={
          <span
            className="tabular-nums"
            title={data.count === 1 ? "1 variable" : `${data.count} variables`}
          >
            {data.count}
          </span>
        }
        onPointerEnter={warmSyntaxCodeEditorModule}
        onFocus={warmSyntaxCodeEditorModule}
        onClick={() => {
          warmSyntaxCodeEditorModule()
          setOpen(true)
        }}
      >
        Environment
      </InfoRailButton>
      {open ? (
        <AppDocumentDialog
          app={app}
          canManage={
            app.permissions.includes("app.manage") && appRelayAvailable(app)
          }
          deploying={app.deployment?.state === "running"}
          kind="environment"
          environmentLinks={data.environmentLinks}
          notice={
            data.held ? (
              <p className="truncate" title={data.held.names.join(", ")}>
                Set by {data.held.by}:{" "}
                <span className="font-mono">{data.held.names.join(", ")}</span>
              </p>
            ) : undefined
          }
          saved={data.environment}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  )
})

function environmentSummary({
  environmentLinks,
  kilnFile,
  config,
  environmentHidden,
}: {
  kilnFile: { environment: ReadonlyArray<string>; path: string } | null
  config: { environment: string }
  environmentLinks: EnvironmentLinks
  environmentHidden: boolean
}) {
  const names = new Set(appEnvironmentVariables(config.environment).keys())
  for (const link of environmentLinks) names.add(link.name)
  return {
    count: names.size,
    environmentLinks,
    environment: config.environment,
    // The variables its Kiln file set, which stay as they are.
    held:
      kilnFile && kilnFile.environment.length > 0
        ? { by: kilnFile.path, names: kilnFile.environment }
        : null,
    hidden: environmentHidden,
  }
}

// Loaded on first click, so the rail doesn't carry it.
const AppTransferOwnershipDialog = React.lazy(async () => ({
  default: (await import("@/components/app/app-transfer-ownership-dialog"))
    .AppTransferOwnershipDialog,
}))

// Shows once the owner loads, so it doesn't stand in for the platform first.
const AppOwner = React.memo(function AppOwner({
  appId,
  relayId,
}: {
  appId: string
  relayId: string
}) {
  const { data } = useQuery(appOwnerQueryOptions(relayId, appId))
  const owner = data?.owner
  const [transferring, setTransferring] = React.useState(false)
  const [transferMounted, setTransferMounted] = React.useState(false)
  if (data === undefined) return null
  return (
    <>
      <OwnerCard
        action={
          data.canTransfer ? (
            <Button
              size="xs"
              type="button"
              variant="ghost"
              onClick={() => {
                setTransferMounted(true)
                setTransferring(true)
              }}
            >
              <ArrowRightLeft /> Transfer
            </Button>
          ) : null
        }
        email={owner?.email ?? null}
        name={owner?.name ?? null}
        userId={owner?.userId ?? null}
      />
      {transferMounted ? (
        <React.Suspense fallback={null}>
          <AppTransferOwnershipDialog
            appId={appId}
            open={transferring}
            relayId={relayId}
            onOpenChange={setTransferring}
          />
        </React.Suspense>
      ) : null}
    </>
  )
})

// Where the app deploys from, what it runs now, and the way to its
// deployments and their logs.
const AppDeploymentCard = React.memo(function AppDeploymentCard({
  app,
}: {
  app: App
}) {
  const { data: summary } = useQuery(
    appDeploymentSummaryQueryOptions(app.relayId, app.id)
  )
  // What the running containers were built from, as the Relay labels them.
  const runningCommit =
    appContainers(app).find((container) => container.running)?.labels[
      "kiln.app.commit"
    ] ?? null
  const current =
    summary?.current?.commitSha === runningCommit ? summary?.current : null
  const latest = summary?.latest ?? null
  const source = summary?.source ?? null
  const canReadLogs = app.permissions.includes("instance.logs.read")
  return (
    <InfoRailCard
      icon={<Rocket />}
      title="Deployment"
      action={
        latest ? (
          <StatusIndicator status={deploymentStatusPresentation(latest)} />
        ) : null
      }
      sections={
        <div className="grid grid-cols-2 divide-x divide-border/60 border-t">
          <Link
            to="/infra/deployments"
            search={{ appId: app.id, relayId: app.relayId }}
            className={railFooterLinkClassName}
          >
            <History />
            History
          </Link>
          {canReadLogs ? (
            <Link
              to="/app/$appId/logs"
              params={{ appId: app.id }}
              search={{ stream: "deployment" }}
              className={railFooterLinkClassName}
            >
              <ScrollText />
              Logs
            </Link>
          ) : (
            <span
              className={cn(
                railFooterLinkClassName,
                "pointer-events-none opacity-50"
              )}
            >
              <ScrollText />
              Logs
            </span>
          )}
        </div>
      }
    >
      <InfoFact label="Source">
        {source ? (
          <a
            className="flex min-w-0 items-center gap-1.5 hover:text-primary-ink"
            href={source.repositoryUrl}
            rel="noreferrer"
            target="_blank"
            title={`${source.repository} on ${source.branch}`}
          >
            <GitHubMark className="size-3.5 shrink-0" />
            <span className="truncate font-mono text-xs">
              {source.repository}
            </span>
          </a>
        ) : (
          <span className="text-muted-foreground">
            {summary ? sourceTypeLabels[summary.sourceType] : "…"}
          </span>
        )}
      </InfoFact>
      {/* Held in place for GitHub apps, so a deploy finishing in the
          background doesn't move the card. */}
      {summary?.sourceType === "github" ? (
        <InfoFact label="Running">
          {runningCommit ? (
            <a
              className="flex min-w-0 items-center gap-1.5 hover:text-primary-ink"
              href={
                current?.commitUrl ??
                (source
                  ? `${source.repositoryUrl}/commit/${runningCommit}`
                  : undefined)
              }
              rel="noreferrer"
              target="_blank"
              title={current?.commitMessage ?? runningCommit}
            >
              <GitCommitHorizontal className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="shrink-0 font-mono text-xs">
                {shortCommit(runningCommit)}
              </span>
              {current?.commitMessage ? (
                <span className="truncate text-xs text-muted-foreground">
                  {current.commitMessage}
                </span>
              ) : null}
            </a>
          ) : (
            <span className="text-muted-foreground">Not running</span>
          )}
        </InfoFact>
      ) : null}
      {summary?.imageUpdates ? (
        <InfoFact label="Updates">
          <AppUpdatesStatus app={app} updates={summary.imageUpdates} />
        </InfoFact>
      ) : null}
      <InfoFact
        label={latest?.status === "running" ? "Started" : "Last deploy"}
      >
        {latest ? (
          <RelativeTime timestamp={Date.parse(latest.startedAt)} />
        ) : (
          <span className="text-muted-foreground">
            {summary ? "Never" : "…"}
          </span>
        )}
      </InfoFact>
    </InfoRailCard>
  )
})

const railFooterLinkClassName =
  "flex h-9 items-center justify-center gap-1.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-muted/60 hover:text-foreground focus-visible:bg-muted/60 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset [&_svg]:size-3.5"

// The App's updates, which whoever may deploy it decides, and its Logs
// page to follow one deploying.
function AppUpdatesStatus({
  app,
  updates,
}: {
  app: App
  updates: InstanceUpdates
}) {
  const navigate = useNavigate()
  const canReadLogs = app.permissions.includes("instance.logs.read")
  const instance = React.useMemo(
    (): UpdatedInstance => ({
      canDeploy: app.permissions.includes("instance.deploy"),
      followDeployment: canReadLogs
        ? () =>
            navigate({
              params: { appId: app.id },
              search: { stream: "deployment" },
              to: "/app/$appId/logs",
            })
        : undefined,
      id: app.id,
      kind: "app",
      relayId: app.relayId,
    }),
    [app.id, app.permissions, app.relayId, canReadLogs, navigate]
  )
  return <InstanceUpdatesStatus instance={instance} updates={updates} />
}
