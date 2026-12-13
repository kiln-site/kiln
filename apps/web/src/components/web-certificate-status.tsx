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

const dnsDetail = {
  ready: "DNS points to this Relay.",
  missing: "The hostname has no address yet.",
  elsewhere: "DNS points elsewhere. A proxy may hide the Relay.",
  propagating: "Public DNS still differs from the authoritative records.",
  unknown: "The Relay could not verify DNS.",
}

function RetryCountdown({ deadline }: { deadline: number }) {
  const [now, setNow] = React.useState(Date.now)
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000))
  return (
    <span>
      {seconds
        ? "Next attempt in " +
          Math.floor(seconds / 60) +
          "m " +
          (seconds % 60) +
          "s."
        : "Checking DNS before retrying."}
    </span>
  )
}

const utcTime = (timestamp: number) =>
  new Date(timestamp).toISOString().slice(0, 19).replace("T", " ") + " UTC"

export function certificatePresentation(
  certificate: WebHostnameCertificate,
  canCheck: boolean
): IdentityStatusPresentation {
  const { retryAt, dns, checkedAt, error, failed, deferred } = certificate
  const detail = [
    deferred ? "Issuance is paused until you request a certificate." : null,
    dns ? dnsDetail[dns] : null,
    checkedAt ? "Checked " + utcTime(checkedAt) : null,
    error,
    retryAt ? "Retry after " + utcTime(retryAt) : null,
    canCheck ? "Click to check again and see retry options." : null,
  ]
    .filter(Boolean)
    .join("\n")
  if (retryAt) return { detail, label: "Rate limited", tone: "warning" }
  if (deferred) return { detail, label: "Deferred", tone: "info" }
  if (
    certificate.waitingFor === "dns" ||
    (!error && failed && dns && dns !== "ready")
  )
    return { detail, label: "Waiting for DNS", tone: "info" }
  if (failed) return { detail, label: "Unverified", tone: "danger" }
  return { detail, label: "Verifying", tone: "warning" }
}

type Check = {
  hostname: string
  action: "check" | "retry" | "force" | "restart"
}

export function useCheckWebCertificate(resource: WebHostnameResourceRef) {
  const { relayId, resourceId, resourceType } = resource
  const { isPending, mutate } = useMutation({
    mutationFn: ({ hostname, action }: Check) =>
      checkWebCertificate({
        data: { hostname, relayId, resourceId, resourceType, action },
      }),
    onError: (cause, { hostname, action }) =>
      showToast({
        message: "Could not confirm the certificate for " + hostname,
        description:
          action === "restart" &&
          (cause.name === "TimeoutError" ||
            /^(?:failed to fetch|load failed|networkerror when attempting to fetch resource|the request timed out)\.?$/i.test(
              cause.message
            ))
            ? "Restarting the proxy can interrupt this request. Check its status again shortly."
            : cause.message,
        type: "error",
      }),
    onSuccess: ({ asked, certificate, canRestart }, { hostname, action }) => {
      if (!certificate)
        return showToast({
          message: "No pending certificate for " + hostname,
          type: "info",
        })
      if (asked)
        return showToast({
          message: "Requested a certificate for " + hostname,
          type: "success",
        })
      if (certificate.retryAt && certificate.retryAt > Date.now())
        return showToast({
          message: "Let's Encrypt limited requests for " + hostname,
          description: <RetryCountdown deadline={certificate.retryAt} />,
          type: "warning",
        })
      if (!certificate.failed && certificate.waitingFor === "certificate")
        return showToast({ message: "Verifying " + hostname, type: "info" })
      const blocked = certificate.dns !== "ready"
      const restart = certificate.accountRefused
      if (restart && !canRestart)
        return showToast({
          message: "The ACME account was refused",
          description:
            "Ask a Relay administrator to review the proxy for " +
            hostname +
            ".",
          type: "warning",
        })
      if (action !== "check")
        return showToast({
          message: "No certificate requested for " + hostname,
          description: blocked
            ? dnsDetail[certificate.dns ?? "unknown"]
            : "The Relay cannot retry yet. Check again later.",
          type: "warning",
        })
      const next = restart ? "restart" : blocked ? "force" : "retry"
      return showToast({
        message: hostname,
        duration: 15000,
        description: restart
          ? "The ACME account was refused. Restarting this Relay’s proxy briefly interrupts every site it serves, including Hearth if hosted here." +
            (blocked
              ? " This retry overrides DNS readiness and could cost a failed validation."
              : "")
          : blocked
            ? dnsDetail[certificate.dns ?? "unknown"] +
              " Forcing a request may use a failed validation attempt."
            : "DNS is ready. Request a certificate now?",
        type: blocked || restart ? "warning" : "info",
        action: {
          label: restart ? "Restart proxy" : blocked ? "Force retry" : "Retry",
          onClick: () => mutate({ hostname, action: next }),
        },
      })
    },
  })
  const check = React.useCallback(
    (hostname: string) => mutate({ hostname, action: "check" }),
    [mutate]
  )
  return { check, checking: isPending }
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
