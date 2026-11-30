import type { ResourceKind } from "@workspace/contracts"
import * as React from "react"
import { Container, CornerUpRight } from "lucide-react"

import { InstanceCard } from "@/components/instance-card"
import { PortKindIcon } from "@/components/instance-kind-icon"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import {
  InstancePickerField,
  PickerCard,
} from "@/components/instance-picker-field"

/** The instance a route belongs to, as its target picker shows it. */
export interface TargetInstance {
  /** The name it answers to on its own network. */
  address: string
  identity: { id: string; kind: ResourceKind; relayId: string }
  name: string
  /** An App's services; none for an instance of one container. */
  services: ReadonlyArray<{ address: string; name: string }>
}

/** A route a redirect can lead to. */
export interface RedirectTarget {
  address: string
  id: string
}

/** A port a domain can be a name for. */
export interface PortTarget {
  id: string
  /** Its Relay port and protocol, such as "25565 · TCP". */
  meta: string
  name: string
}

const servicePrefix = "service:"
const routePrefix = "route:"
const portPrefix = "port:"
const noPorts: ReadonlyArray<PortTarget> = []
const noRedirects: ReadonlyArray<RedirectTarget> = []

function RedirectCard({ address }: { address: string }) {
  return (
    <PickerCard
      icon={<CornerUpRight className="size-3.5" />}
      meta="Redirect"
      metaClassName=""
      name={address}
    />
  )
}

function PortCard({ port }: { port: PortTarget }) {
  return (
    <PickerCard
      icon={<PortKindIcon className="size-3.5" />}
      meta={port.meta}
      name={port.name}
    />
  )
}

/**
 * What a route goes to. Into the container: the instance, or one of an
 * App's services. Or to a port it has open, which makes this a name for
 * that port. Or to another of the instance's routes, which makes this one a
 * redirect to it.
 */
export const TargetField = React.memo(function TargetField({
  disabled = false,
  instance,
  portId = null,
  ports = noPorts,
  redirectId = null,
  redirectTargets = noRedirects,
  service,
  onPort,
  onRedirect,
  onService,
}: {
  disabled?: boolean
  instance: TargetInstance
  // The open port it's a name for; null otherwise.
  portId?: string | null
  // The open ports it could be a name for.
  ports?: ReadonlyArray<PortTarget>
  // The route it redirects to; null otherwise.
  redirectId?: string | null
  // The routes it could redirect to.
  redirectTargets?: ReadonlyArray<RedirectTarget>
  service: string | null
  onPort?: (portId: string) => void
  onRedirect?: (routeId: string) => void
  onService: (service: string | null) => void
}) {
  const { identity } = instance
  const items = React.useMemo((): Array<InstancePickerItem> => {
    const containers: Array<InstancePickerItem> =
      instance.services.length === 0
        ? [
            {
              identity,
              key: servicePrefix,
              meta: instance.address,
              name: instance.name,
            },
          ]
        : instance.services.map((candidate) => ({
            card: (
              <PickerCard
                icon={<Container className="size-3.5" />}
                meta={candidate.address}
                name={candidate.name}
              />
            ),
            identity,
            key: `${servicePrefix}${candidate.name}`,
            meta: candidate.address,
            name: candidate.name,
          }))
    return [
      ...containers,
      ...ports.map((port) => ({
        card: <PortCard port={port} />,
        identity,
        key: `${portPrefix}${port.id}`,
        meta: port.meta,
        name: port.name,
      })),
      ...redirectTargets.map((route) => ({
        card: <RedirectCard address={route.address} />,
        identity,
        key: `${routePrefix}${route.id}`,
        meta: "Redirect",
        name: route.address,
      })),
    ]
  }, [identity, instance, ports, redirectTargets])
  const port = ports.find(({ id }) => id === portId)
  const redirect = redirectTargets.find(({ id }) => id === redirectId)
  const chosenService = instance.services.find(({ name }) => name === service)
  const selectedKeys = React.useMemo(
    () =>
      new Set([
        port
          ? `${portPrefix}${port.id}`
          : redirect
            ? `${routePrefix}${redirect.id}`
            : `${servicePrefix}${chosenService?.name ?? ""}`,
      ]),
    [chosenService, port, redirect]
  )
  return (
    <InstancePickerField
      disabled={disabled}
      label="Target"
      labelClassName="type-label mb-1.5 block"
      title="Choose what it goes to"
      value={
        port ? (
          <PortCard port={port} />
        ) : redirect ? (
          <RedirectCard address={redirect.address} />
        ) : chosenService ? (
          <PickerCard
            icon={<Container className="size-3.5" />}
            meta={chosenService.address}
            name={`${instance.name} · ${chosenService.name}`}
          />
        ) : (
          <InstanceCard
            className="min-w-0 flex-1 gap-2 text-left"
            iconClassName="size-7 border-0 bg-muted/55"
            instance={identity}
            meta={instance.address}
            metaClassName="font-mono"
            name={instance.name}
            nameClassName="type-control-sm"
          />
        )
      }
    >
      {(close) => (
        <InstancePickerContent
          ariaLabel="Targets"
          favoritesFilter={false}
          filterBar={false}
          items={items}
          selectedKeys={selectedKeys}
          onSelect={(chosen) => {
            if (chosen.key.startsWith(portPrefix))
              onPort?.(chosen.key.slice(portPrefix.length))
            else if (chosen.key.startsWith(routePrefix))
              onRedirect?.(chosen.key.slice(routePrefix.length))
            else onService(chosen.key.slice(servicePrefix.length) || null)
            close()
          }}
        />
      )}
    </InstancePickerField>
  )
})
