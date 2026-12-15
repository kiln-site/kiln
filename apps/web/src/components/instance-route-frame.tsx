import * as React from "react"
import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query"

import { InstanceWorkspace } from "@/components/instance-workspace"
import { ensuringPromise, recoverPromise } from "@/effect/promise"
import { canAccessInstancePermission } from "@/lib/navigation-destinations"
import {
  accessCapabilitiesQueryOptions,
  uiPreferencesQueryOptions,
} from "@/lib/query-options"
import type { UiPreferences } from "@/lib/query-options"
import { applyProvisioningInstance } from "@/lib/realtime-client"
import { selectInstanceWorkspaceInstance } from "@/lib/relay-selectors"
import { useServerSnapshot } from "@/lib/use-server-workspace"
import { getFreshRelayInstance } from "@/server/relay"

const initialProvisioningReconciliationDelayMs = 1_000
const maximumProvisioningReconciliationDelayMs = 10_000

function selectFileTreePreferences(preferences: UiPreferences) {
  return {
    fileTreeCollapsed: preferences.fileTreeCollapsed,
    fileTreeWidth: preferences.fileTreeWidth,
  }
}

export const InstanceRouteFrame = React.memo(function InstanceRouteFrame({
  children,
  serverId,
}: {
  children: React.ReactNode
  serverId: string
}) {
  const selectInstance = React.useMemo(
    () => selectInstanceWorkspaceInstance(serverId),
    [serverId]
  )
  const { data: instance } = useServerSnapshot(selectInstance)
  const { data: capabilities } = useSuspenseQuery(
    accessCapabilitiesQueryOptions()
  )
  const { data: uiPreferences } = useSuspenseQuery({
    ...uiPreferencesQueryOptions(),
    select: selectFileTreePreferences,
  })
  const instanceId = instance?.id
  const relayId = instance?.relayId

  const fileTreePreferences = React.useMemo(
    () => ({
      collapsed: uiPreferences.fileTreeCollapsed,
      width: uiPreferences.fileTreeWidth,
    }),
    [uiPreferences.fileTreeCollapsed, uiPreferences.fileTreeWidth]
  )
  const permissions = React.useMemo(() => {
    const can = (
      permission: Parameters<typeof canAccessInstancePermission>[2]
    ): boolean =>
      instanceId && relayId
        ? canAccessInstancePermission(
            capabilities,
            { id: instanceId, relayId },
            permission
          )
        : false

    return {
      consoleRead: can("instance.console.read"),
      consoleWrite: can("instance.console.write"),
      // Copying a server, to duplicate or move it, reads its files and
      // settings; where it can go is up to the Relays.
      copyServer:
        can("instance.files.read") && can("instance.configuration.read"),
      deleteServer: can("instance.delete"),
      deploy: can("instance.deploy"),
      filesDelete: can("instance.files.delete"),
      filesWrite: can("instance.files.write"),
      networkRead: can("instance.network.read"),
      networkPublicPortWrite: can("instance.network.public-port.write"),
      networkWrite: can("instance.network.write"),
      tunnelRename: can("instance.tunnel.rename"),
      powerStart: can("instance.power.start"),
      powerRestart: can("instance.power.restart"),
      configurationRead: can("instance.configuration.read"),
      configurationWrite: can("instance.configuration.write"),
      limitsWrite: can("instance.limits.write"),
      logsRead: can("instance.logs.read"),
      shareLogs: can("instance.logs.share"),
    }
  }, [capabilities, instanceId, relayId])

  if (!instance) return null

  return (
    <>
      {instance.provisioning ? (
        <ProvisioningReconciler
          instanceId={instance.id}
          relayId={instance.relayId}
        />
      ) : null}
      <InstanceWorkspace
        instance={instance}
        fileTreePreferences={fileTreePreferences}
        permissions={permissions}
      >
        {children}
      </InstanceWorkspace>
    </>
  )
})

function ProvisioningReconciler({
  instanceId,
  relayId,
}: {
  instanceId: string
  relayId: string
}) {
  const queryClient = useQueryClient()

  React.useEffect(() => {
    let closed = false
    let inFlight = false
    let attempt = 0
    let nextAttemptAt =
      performance.now() + initialProvisioningReconciliationDelayMs

    const interval = setInterval(() => {
      if (inFlight || performance.now() < nextAttemptAt) return
      inFlight = true
      void ensuringPromise(
        () =>
          recoverPromise(
            () =>
              getFreshRelayInstance({
                data: { instanceId, relayId },
              }).then((updated) => {
                if (closed) return
                if (updated) applyProvisioningInstance(queryClient, updated)
              }),
            () => undefined
          ),
        () => {
          inFlight = false
          attempt += 1
          nextAttemptAt =
            performance.now() +
            Math.min(
              initialProvisioningReconciliationDelayMs * 2 ** attempt,
              maximumProvisioningReconciliationDelayMs
            )
        }
      )
    }, initialProvisioningReconciliationDelayMs)

    return () => {
      closed = true
      clearInterval(interval)
    }
  }, [instanceId, queryClient, relayId])

  return null
}
