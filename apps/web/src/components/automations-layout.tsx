import { instanceKind } from "@workspace/contracts"
import * as React from "react"
import { useSuspenseQuery } from "@tanstack/react-query"
import { Link, Outlet, useNavigate, useSearch } from "@tanstack/react-router"

import { SectionNavigation } from "@/components/section-navigation"
import type { ServerPickerOption } from "@/components/server-scope-picker"
import { ServerScopePicker } from "@/components/server-scope-picker"
import {
  ScheduleScopeContext,
  type ScheduleScope,
  type ScheduleScopeKind,
} from "@/components/schedule-scope"
import { automationDestinations } from "@/lib/navigation-destinations"
import {
  relaySnapshotQueryOptions,
  scheduleOptionsQueryOptions,
} from "@/lib/query-options"
import { getRelaySnapshot } from "@/server/relay"
import { getScheduleOptions } from "@/server/schedules"

type ScheduleOption = Awaited<ReturnType<typeof getScheduleOptions>>[number]
type RelaySnapshot = Awaited<ReturnType<typeof getRelaySnapshot>>

export const AutomationsShell = React.memo(function AutomationsShell({
  children,
}: {
  children: React.ReactNode
}) {
  const { data: targets } = useSuspenseQuery({
    ...scheduleOptionsQueryOptions(),
    notifyOnChangeProps: ["data"],
  })
  const { data: instances } = useSuspenseQuery({
    ...relaySnapshotQueryOptions(),
    notifyOnChangeProps: ["data"],
    select: selectScheduleScopeInstances,
  })
  const kind = useSearch({
    from: "/_app/automations",
    select: (search) => search.kind,
  })
  const relay = useSearch({
    from: "/_app/automations",
    select: (search) => search.relay,
  })
  const target = useSearch({
    from: "/_app/automations",
    select: (search) => search.target,
  })
  const navigate = useNavigate({ from: "/automations" })
  const options = React.useMemo(
    () => scheduleScopeOptions(targets, instances),
    [instances, targets]
  )
  const selected = React.useMemo(
    () =>
      options.find(
        (option) =>
          option.id === target &&
          option.kind === kind &&
          option.relayId === relay
      ) ?? null,
    [kind, options, relay, target]
  )
  const selectedKind = kind && !target ? kind : null
  const scope = React.useMemo(
    (): ScheduleScope | null =>
      selected ?? (selectedKind ? { kind: selectedKind } : null),
    [selected, selectedKind]
  )
  const selectKind = React.useCallback(
    (nextKind: ScheduleScopeKind) => {
      void navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          kind: nextKind,
          relay: undefined,
          target: undefined,
        }),
      })
    },
    [navigate]
  )
  const selectScope = React.useCallback(
    (option: ServerPickerOption<ScheduleScopeKind> | null) => {
      void navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          kind: option?.kind,
          relay: option?.relayId,
          target: option?.id,
        }),
      })
    },
    [navigate]
  )

  return (
    <ScheduleScopeContext.Provider value={scope}>
      <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
        <header className="mx-auto w-full max-w-[90rem] shrink-0 px-3 pt-3 sm:px-5">
          <ServerScopePicker<ScheduleScopeKind>
            allLabel="All instances"
            ariaLabel="Accessible schedule targets"
            changeLabel="Change instance"
            chooseLabel="Choose instance"
            emptyMessage="No accessible schedule targets found."
            selectedKind={selectedKind}
            selectedServer={selected}
            servers={options}
            onSelect={selectScope}
            onSelectKind={selectKind}
          />
          <AutomationsNavigation />
        </header>
        <div
          data-slot="automations-content"
          className="min-h-0 flex-1 overflow-y-auto [contain:paint]"
        >
          {children}
        </div>
      </div>
    </ScheduleScopeContext.Provider>
  )
})

export function AutomationsRouteOutlet() {
  return <Outlet />
}

const AutomationsNavigation = React.memo(function AutomationsNavigation() {
  return (
    <SectionNavigation
      className="mb-6"
      label="Automation sections"
      sections={automationDestinations}
      title="Automations"
      renderLink={(tab, props) => (
        <Link
          to={tab.to}
          activeOptions={{ exact: false }}
          search={(previous) => ({
            // Backups' search can scope to an App, which automations don't.
            kind: previous.kind === "app" ? undefined : previous.kind,
            relay: previous.relay,
            target: previous.target,
          })}
          {...props}
        />
      )}
    />
  )
})

function scheduleScopeOptions(
  targets: ReadonlyArray<ScheduleOption>,
  instances: ReadonlyArray<{
    id: string
    name: string
    relayId: string
    relayName: string
  }>
): Array<ServerPickerOption<ScheduleScopeKind>> {
  const instancesById = new Map(
    instances.map((instance) => [
      `${instance.relayId}:${instance.id}`,
      instance,
    ])
  )
  const options: Array<ServerPickerOption<ScheduleScopeKind>> = []
  for (const target of targets) {
    // A volume is no instance to scope automations to; its schedules show
    // under its Relay's other targets, or unscoped.
    if (
      !target.available ||
      target.kind === "volume" ||
      target.kind === "relay"
    )
      continue
    options.push({
      description: `${scheduleTargetKindLabel(target.kind)} · ${target.relayName} · ${target.id}`,
      id: target.id,
      kind: target.kind === "node" ? "relay" : instanceKind(target.kind),
      name:
        target.kind === "instance"
          ? (instancesById.get(`${target.relayId}:${target.id}`)?.name ??
            target.name)
          : target.name,
      relayId: target.relayId,
      relayName:
        target.kind === "instance"
          ? (instancesById.get(`${target.relayId}:${target.id}`)?.relayName ??
            target.relayName)
          : target.relayName,
    })
  }
  return options
}

function selectScheduleScopeInstances(snapshot: RelaySnapshot) {
  return snapshot.instances.map(({ id, name, relayId, relayName }) => ({
    id,
    name,
    relayId,
    relayName,
  }))
}

function scheduleTargetKindLabel(kind: ScheduleOption["kind"]) {
  if (kind === "instance") return "Game Server"
  if (kind === "database") return "Database"
  if (kind === "app") return "App"
  return "Relay"
}
