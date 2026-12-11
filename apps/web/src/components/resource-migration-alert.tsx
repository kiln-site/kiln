import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { RotateCcw, TriangleAlert, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"

import {
  ResourceMigrationDialog,
  type MigratedResource,
} from "@/components/resource-migration-dialog"
import { readDismissedIds, saveDismissedIds } from "@/lib/dismissed-ids"
import { relaysQueryOptions } from "@/lib/query-options"
import { resourceMigrationsQueryOptions } from "@/lib/resource-migration-queries"
import type { ResourceMigrationView } from "@/lib/resource-migrations.server"

const dismissedStorageKey = "kiln.resourceMigrationAlerts.dismissed"

const subjects: Record<MigratedResource["kind"], string> = {
  app: "App",
  database: "database",
  instance: "game server",
  volume: "volume",
}

/**
 * Says on a game server's, database's, or App's page that the person's
 * latest move or duplicate of it failed: why, what was left on each Relay,
 * and a way to try again, until they close it. It reads the list the
 * progress toasts already keep, so it costs no request of its own, and
 * renders again only when this resource's latest copy changes.
 */
export const ResourceMigrationAlert = React.memo(
  function ResourceMigrationAlert({
    canRetry,
    relayConnected,
    resource,
  }: {
    canRetry: boolean
    relayConnected: boolean
    resource: MigratedResource
  }) {
    const select = React.useCallback(
      (migrations: ReadonlyArray<ResourceMigrationView>) => {
        // Newest first: a later copy that ran or finished settles it.
        const latest = migrations.find(
          (migration) =>
            migration.source.id === resource.id &&
            migration.source.relayId === resource.relayId
        )
        return latest?.state === "failed" ? latest : null
      },
      [resource.id, resource.relayId]
    )
    const { data: failed = null } = useQuery({
      ...resourceMigrationsQueryOptions(),
      select,
    })
    const [dismissed, setDismissed] = React.useState<ReadonlySet<string>>(
      () => new Set()
    )
    const [retrying, setRetrying] =
      React.useState<ResourceMigrationView | null>(null)
    // Read once there's something to hide, not on every page.
    const closed = React.useMemo(
      () => (failed ? readDismissedIds(dismissedStorageKey) : new Set()),
      [failed]
    )
    if (retrying) {
      return (
        <ResourceMigrationDialog
          open
          initialDestinationId={retrying.destination.relayId}
          initialMode={retrying.mode}
          resource={resource}
          onOpenChange={(open) => {
            if (!open) setRetrying(null)
          }}
        />
      )
    }
    if (!failed || closed.has(failed.id) || dismissed.has(failed.id)) {
      return null
    }
    const dismiss = () => {
      const ids = readDismissedIds(dismissedStorageKey)
      ids.add(failed.id)
      saveDismissedIds(dismissedStorageKey, ids)
      setDismissed((current) => new Set(current).add(failed.id))
    }
    return (
      <FailedMigration
        canRetry={canRetry}
        migration={failed}
        relayConnected={relayConnected}
        subject={subjects[resource.kind]}
        onDismiss={dismiss}
        onRetry={() => setRetrying(failed)}
      />
    )
  }
)

function FailedMigration({
  canRetry,
  migration,
  onDismiss,
  onRetry,
  relayConnected,
  subject,
}: {
  canRetry: boolean
  migration: ResourceMigrationView
  onDismiss: () => void
  onRetry: () => void
  relayConnected: boolean
  subject: string
}) {
  const destinationRelayId = migration.destination.relayId
  const selectRelayName = React.useCallback(
    (relays: ReadonlyArray<{ id: string; name: string }>) =>
      relays.find((relay) => relay.id === destinationRelayId)?.name ?? null,
    [destinationRelayId]
  )
  const { data: relayName = null } = useQuery({
    ...relaysQueryOptions(),
    select: selectRelayName,
  })
  const where =
    migration.mode === "migrate"
      ? relayName
        ? `to ${relayName}`
        : "to another Relay"
      : relayName && migration.source.relayId !== destinationRelayId
        ? `to ${relayName}`
        : ""
  const there = relayName ?? "the other Relay"
  return (
    <section
      role="alert"
      className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/8 px-4 py-3 light:bg-red-500/6"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-red-500/35 text-red-300 light:text-red-700">
        <TriangleAlert className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="type-card-title">
          {migration.mode === "migrate" ? "Moving" : "Duplicating"} this{" "}
          {subject} {where ? `${where} ` : ""}failed
        </p>
        <p className="type-meta mt-0.5 text-muted-foreground">
          {sentence(migration.error ?? "It stopped for an unknown reason")}{" "}
          {migration.step === "finish"
            ? `Its copy, ${migration.destination.name}, was already made on ${there} and is kept: check it before trying again, or delete it.`
            : `Kiln removes what it made on ${there} and leaves this ${subject} as it was, running again if it was. Anything it couldn't undo is named above.`}
        </p>
        {canRetry ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              disabled={!relayConnected}
              size="sm"
              title={relayConnected ? undefined : "Reconnect its Relay first"}
              variant="outline"
              onClick={onRetry}
            >
              <RotateCcw />
              Try again
            </Button>
          </div>
        ) : null}
      </div>
      <Button
        aria-label="Dismiss"
        className="-mt-1 -mr-2 shrink-0"
        size="icon-sm"
        title="Dismiss"
        variant="ghost"
        onClick={onDismiss}
      >
        <X />
      </Button>
    </section>
  )
}

function sentence(text: string): string {
  return /[.!?]$/u.test(text) ? text : `${text}.`
}
