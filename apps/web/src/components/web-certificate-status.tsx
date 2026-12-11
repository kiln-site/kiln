import * as React from "react"
import { useMutation } from "@tanstack/react-query"

import { showToast } from "@workspace/ui/components/sonner"

import type { IdentityStatusPresentation } from "@/components/identity-name"
import { StatusIndicator } from "@/components/status-indicator"
import type { WebHostnameResourceRef } from "@/components/web-hostname-dns"
import {
  checkWebCertificate,
  type WebHostnameCertificate,
} from "@/server/domains"

/** How a web route hostname still waiting on its certificate shows. */
export function certificatePresentation(
  certificate: WebHostnameCertificate,
  canCheck: boolean
): IdentityStatusPresentation {
  if (certificate.waitingFor === "dns" && certificate.failed) {
    return {
      detail: `Its DNS doesn't point here yet.${canCheck ? "\nClick to check again." : ""}`,
      label: "Waiting for DNS",
      tone: "info",
    }
  }
  if (certificate.waitingFor === "certificate" && certificate.failed) {
    const retry = certificate.accountRefused
      ? "\nClick to restart its Relay's proxy, which registers a new account. The Relay's routes drop for a few seconds."
      : "\nClick to retry."
    return {
      detail: `No certificate yet.${certificate.error ? `\n${certificate.error}` : ""}${canCheck ? retry : ""}`,
      label: "Unverified",
      tone: "danger",
    }
  }
  return {
    detail: "Getting its certificate.",
    label: "Verifying",
    tone: "warning",
  }
}

/**
 * Has a hostname's Relay check it again now, saying what it found. Each
 * kind of instance is asked about as what it is.
 */
export function useCheckWebCertificate(resource: WebHostnameResourceRef) {
  const { relayId, resourceId, resourceType } = resource
  const { isPending, mutate } = useMutation({
    mutationFn: (hostname: string) =>
      checkWebCertificate({
        data:
          resourceType === "app"
            ? { hostname, relayId, resourceId, resourceType }
            : resourceType === "database"
              ? { hostname, relayId, resourceId, resourceType }
              : { hostname, relayId, resourceId, resourceType },
      }),
    onError: (cause, hostname) =>
      showToast({
        description: cause instanceof Error ? cause.message : String(cause),
        message: `Couldn't check ${hostname}`,
        type: "error",
      }),
    onSuccess: ({ asked, certificate, restarted }, hostname) =>
      showToast(
        certificate === null
          ? { message: `${hostname} has its certificate`, type: "success" }
          : certificate.waitingFor === "dns"
            ? { message: `${hostname} doesn't resolve yet`, type: "warning" }
            : asked
              ? {
                  ...(restarted
                    ? {
                        description:
                          "Restarted its Relay's proxy, which registers a new account.",
                      }
                    : {}),
                  message: `Asked Let's Encrypt for ${hostname}'s certificate`,
                  type: "info",
                }
              : {
                  description:
                    "Let's Encrypt allows only a few attempts an hour. Try again later.",
                  message: `${hostname} has no certificate yet`,
                  type: "info",
                }
      ),
  })
  return { check: mutate, checking: isPending }
}

/** The status of one hostname's certificate, which checks again when clicked. */
export const CertificateStatus = React.memo(function CertificateStatus({
  canChange,
  certificate,
  hostname,
  resource,
}: {
  canChange: boolean
  certificate: WebHostnameCertificate
  hostname: string
  resource: WebHostnameResourceRef
}) {
  const { check, checking } = useCheckWebCertificate(resource)
  return (
    <StatusIndicator
      busy={checking}
      status={certificatePresentation(certificate, canChange)}
      onActivate={canChange ? () => check(hostname) : undefined}
    />
  )
})
