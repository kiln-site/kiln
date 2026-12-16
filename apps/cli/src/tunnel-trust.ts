import { X509Certificate } from "node:crypto"
import { AsnConvert } from "@peculiar/asn1-schema"
import {
  Certificate,
  BasicConstraints,
  id_ce_basicConstraints,
  id_kp_serverAuth,
} from "@peculiar/asn1-x509"
import { tunnelTrustPaths } from "@workspace/contracts"
import { Clock, Effect, Stdio } from "effect"
import { Prompt } from "effect/cli"

import { Hearth } from "./api.js"
import { commandError, toCommandError } from "./errors.js"
import { Json } from "./globals.js"
import { lines, writeErr } from "./output.js"
import { TunnelTrustStore, type TunnelRoot } from "./tunnel-trust-store.js"

const invalid = (id: string) =>
  commandError({
    code: "invalid_ca",
    message: `Refusing the certificate for tunnel ${id}. Expected a current, self-signed Kiln Hearth TLS root.`,
  })

// The format check identifies a Hearth root. Trust still requires an explicit
// human decision about this operator and the fingerprint shown below.
const readRoot = Effect.fn("cli.tunnel.root")(function* (id: string) {
  const { api } = yield* Hearth
  const result = yield* api.instances.tunnelCa({ params: { id } })
  const now = yield* Clock.currentTimeMillis
  return yield* Effect.try({
    try: (): TunnelRoot => {
      const cert = new X509Certificate(result.certificate)
      const rootId = /^CN=Kiln Hearth ([0-9a-f]{12})$/u.exec(cert.subject)?.[1]
      if (
        !cert.ca ||
        cert.keyUsage?.length !== 1 ||
        cert.keyUsage[0] !== id_kp_serverAuth ||
        !rootId ||
        cert.issuer !== cert.subject ||
        !cert.verify(cert.publicKey) ||
        !(Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo))
      )
        throw invalid(id)
      const { extensions } = AsnConvert.parse(
        cert.raw,
        Certificate
      ).tbsCertificate
      const restrictions = extensions?.filter(
        (ext) => ext.extnID === id_ce_basicConstraints
      )
      if (restrictions?.length !== 1 || !restrictions[0]?.critical)
        throw invalid(id)
      const limits = AsnConvert.parse(
        restrictions[0].extnValue,
        BasicConstraints
      )
      if (!limits.cA || limits.pathLenConstraint !== 1) throw invalid(id)
      return {
        id: rootId,
        certificate: cert.toString(),
        fingerprint: cert.fingerprint256,
      }
    },
    catch: () => invalid(id),
  })
})

const visibleTunnel = Effect.fn("cli.tunnel.visible")(function* (
  target?: string
) {
  if (target) return target
  const { api } = yield* Hearth
  const result = yield* api.instances.list({ query: { kind: "tunnel" } })
  return result.instances.find((i) => i.kind === "tunnel")?.id
})

export const tunnelPem = Effect.fn("cli.tunnel.pem")(function* (
  target?: string
) {
  const id = yield* visibleTunnel(target)
  if (!id)
    return yield* commandError({
      code: "no_tunnel",
      message: "You need access to a tunnel to download the Hearth root.",
    })
  const { certificate, fingerprint } = yield* readRoot(id)
  return { certificate, fingerprint }
})

export const interactiveTrust = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  return (
    !(yield* Json) &&
    (yield* stdio.stdinIsTerminal) &&
    (yield* stdio.stdoutIsTerminal) &&
    (yield* stdio.stderrIsTerminal)
  )
})

const inspect = Effect.fn("cli.tunnel.inspect")(function* (
  root: TunnelRoot,
  prompt: boolean
) {
  const { session } = yield* Hearth
  const store = yield* (yield* TunnelTrustStore)(root)
  const status = yield* store.status
  if (status !== "missing" || !prompt) return status
  const origin = new URL(session.url)
  if (origin.protocol !== "https:")
    return yield* commandError({
      code: "insecure_hearth",
      message: "Use an HTTPS Hearth URL to install a Hearth root.",
    })
  yield* writeErr(
    lines([
      `Hearth ${origin.origin} · Kiln Hearth ${root.id}`,
      `SHA-256 ${root.fingerprint}`,
      "Verify this fingerprint with your administrator. This Hearth root can certify ANY HTTPS site. Only continue if you trust the operator.",
    ])
  )
  if (
    !(yield* Prompt.Confirm({
      message: `Trust this Hearth for all its tunnels ${store.scope}?`,
      initial: false,
    }))
  )
    return "skipped" as const
  yield* store.install
  if ((yield* store.status) !== "trusted")
    return yield* commandError({
      code: "trust_not_verified",
      message:
        "Could not confirm trust after installation. Inspect the device certificate store.",
    })
  return "installed" as const
}, Effect.scoped)

export const deviceTrust = Effect.fn("cli.tunnel.trust")(function* (
  target: string | undefined,
  prompt: boolean,
  linksOnly = false
) {
  const { session } = yield* Hearth
  const origin = new URL(session.url).origin
  const id = yield* visibleTunnel(target)
  if (!id) return null
  const root = yield* readRoot(id).pipe(
    Effect.catchTag("CliInvalid", (error) =>
      target ? Effect.fail(error) : Effect.succeed(null)
    )
  )
  if (!root) return null
  const status = linksOnly
    ? ("unchecked" as const)
    : yield* inspect(root, prompt).pipe(
        Effect.mapError((e) =>
          e._tag === "PlatformError"
            ? commandError({
                code: "trust_store_error",
                message: "Could not read or change the local trust store.",
              })
            : e
        )
      )
  const paths = tunnelTrustPaths(id)
  return {
    links: {
      hearth: origin + paths.hearth,
      apple: origin + paths.apple,
      android: origin + paths.android,
    },
    id: root.id,
    tunnelId: id,
    fingerprint: root.fingerprint,
    status,
  }
})

// The account or route is already saved. An unavailable store or an
// interrupted optional setup must not turn it into a failed remote write.
export const offerTrust = Effect.fn("cli.tunnel.offerTrust")(function* (
  id?: string
) {
  if (!(yield* interactiveTrust)) return
  yield* deviceTrust(id, true).pipe(
    Effect.flatMap((root) =>
      root?.status === "installed"
        ? writeErr(
            `Trusted Kiln Hearth ${root.id} for all its tunnels on this device.\n`
          )
        : root?.status === "denied"
          ? writeErr(
              `Kiln Hearth ${root.id} is denied in Keychain Access. Review its trust settings there.\n`
            )
          : Effect.void
    ),
    Effect.catch((error) =>
      writeErr(
        `Device setup skipped. ${toCommandError(error).message} Run kiln tunnel trust to retry.\n`
      )
    )
  )
})
