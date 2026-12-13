import {
  instanceKind,
  type RelayPendingCertificate,
  type ResourceType,
} from "@workspace/contracts"

import { relayConnectionSnapshot } from "@/lib/relay-connection"
import type { WebHostnameCertificate } from "@/server/domains"

interface CertificateOwner {
  readonly relayId: string
  readonly resourceId: string
  readonly resourceType: ResourceType
}

/** A resource's hostnames still waiting on a certificate, from its Relay's snapshot. */
export function pendingWebCertificates(
  owner: CertificateOwner
): Array<WebHostnameCertificate & { hostname: string }> {
  const kind = instanceKind(owner.resourceType)
  return (
    relayConnectionSnapshot(owner.relayId)?.relay?.certificates ?? []
  ).flatMap((pending) =>
    pending.owner.kind === kind && pending.owner.id === owner.resourceId
      ? [{ hostname: pending.hostname, ...certificateState(pending) }]
      : []
  )
}

/** What one of its hostnames waits for; null when nothing does. */
export function pendingWebCertificate(
  owner: CertificateOwner,
  hostname: string
): WebHostnameCertificate | null {
  const name = hostname.toLowerCase()
  const found = pendingWebCertificates(owner).find(
    (pending) => pending.hostname === name
  )
  return found ? certificateState(found) : null
}

export function certificateState(
  pending: Pick<
    RelayPendingCertificate,
    | "checkedAt"
    | "deferred"
    | "dns"
    | "retryAt"
    | "accountRefused"
    | "error"
    | "failed"
    | "waitingFor"
  >
): WebHostnameCertificate {
  return {
    checkedAt: pending.checkedAt,
    deferred: pending.deferred,
    dns: pending.dns,
    retryAt: pending.retryAt,
    accountRefused: pending.accountRefused,
    error: pending.error,
    failed: pending.failed,
    waitingFor: pending.waitingFor,
  }
}
