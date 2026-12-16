import { X509Certificate } from "node:crypto"
import { AsnConvert } from "@peculiar/asn1-schema"
import {
  Certificate,
  NameConstraints,
  id_ce_nameConstraints,
  id_kp_serverAuth,
} from "@peculiar/asn1-x509"
import {
  relayTailscaleDomainSchema,
  tunnelTrustPaths,
} from "@workspace/contracts"
import { Array as Arr, Clock, Effect, Option, Stdio } from "effect"
import { Prompt } from "effect/cli"
import { parse } from "tldts"

import { Hearth } from "./api.js"
import { commandError, toCommandError } from "./errors.js"
import { Json } from "./globals.js"
import { lines, writeErr } from "./output.js"
import { TunnelTrustStore, type TunnelRoot } from "./tunnel-trust-store.js"

const invalid = (id: string) =>
  commandError({
    code: "invalid_ca",
    message: `Refusing the certificate for tunnel ${id}. Expected a current, self-signed Kiln root restricted to private names.`,
  })

// A server response alone must never authorize a general-purpose root.
// Decode the signed constraints to show exactly which suffixes are covered.
const readRoot = Effect.fn("cli.tunnel.root")(function* (id: string) {
  const { api } = yield* Hearth
  const result = yield* api.instances.tunnelCa({ params: { id } })
  const now = yield* Clock.currentTimeMillis
  return yield* Effect.try({
    try: (): TunnelRoot => {
      const cert = new X509Certificate(result.certificate)
      if (
        !cert.ca ||
        cert.keyUsage?.length !== 1 ||
        cert.keyUsage[0] !== id_kp_serverAuth ||
        cert.subject !== "CN=Kiln tunnel " + id ||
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
        (ext) => ext.extnID === id_ce_nameConstraints
      )
      if (restrictions?.length !== 1 || !restrictions[0]?.critical)
        throw invalid(id)
      const limits = AsnConvert.parse(
        restrictions[0].extnValue,
        NameConstraints
      )
      const excluded = limits.excludedSubtrees?.map((s) => s.base.iPAddress)
      if (
        !excluded?.includes("0.0.0.0/0") ||
        !excluded.includes("::/0") ||
        !limits.permittedSubtrees?.length
      )
        throw invalid(id)
      const domains = Array.from(limits.permittedSubtrees, ({ base }) => {
        const domain = relayTailscaleDomainSchema.parse(base.dNSName)
        const parsed = parse("site." + domain, { allowPrivateDomains: true })
        if (
          base.dNSName !== "." + domain ||
          parsed.hostname !== "site." + domain ||
          parsed.isPrivate ||
          parsed.isIp ||
          (parsed.isIcann &&
            domain !== "home.arpa" &&
            !domain.endsWith(".home.arpa")) ||
          /^\d+$/u.test(domain.split(".").at(-1)!) ||
          domain.split(".").some((part) => part.length > 63)
        )
          throw invalid(id)
        return base.dNSName
      })
      return {
        id,
        domains,
        certificate: cert.toString(),
        fingerprint: cert.fingerprint256,
      }
    },
    catch: () => invalid(id),
  })
})

export const tunnelPem = (id: string) =>
  readRoot(id).pipe(
    Effect.map(({ certificate, fingerprint }) => ({ certificate, fingerprint }))
  )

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
      message: "Use an HTTPS Hearth URL to install a tunnel root.",
    })
  yield* writeErr(
    lines([
      `Hearth ${origin.origin} · tunnel ${root.id} · ${root.domains.join(", ")}`,
      `SHA-256 ${root.fingerprint}`,
      "Check this fingerprint with your administrator. This root can authorize HTTPS for these names.",
    ])
  )
  if (
    !(yield* Prompt.Confirm({
      message: `Trust this tunnel ${store.scope}?`,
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
  const { api, session } = yield* Hearth
  const origin = new URL(session.url).origin
  const ids = target
    ? [target]
    : (yield* api.instances.list({ query: { kind: "tunnel" } })).instances
        .filter((i) => i.kind === "tunnel")
        .map((i) => i.id)
  const roots = yield* Effect.forEach(
    ids,
    (id) =>
      readRoot(id).pipe(
        Effect.map(Option.some),
        Effect.catchTag("CliInvalid", (err) =>
          target ? Effect.fail(err) : Effect.succeed(Option.none<TunnelRoot>())
        )
      ),
    { concurrency: 4 }
  )
  return yield* Effect.forEach(Arr.getSomes(roots), (root) =>
    Effect.gen(function* () {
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
      const paths = tunnelTrustPaths(root.id)
      return {
        links: {
          hearth: origin + paths.hearth,
          apple: origin + paths.apple,
          android: origin + paths.android,
        },
        id: root.id,
        domains: root.domains,
        fingerprint: root.fingerprint,
        status,
      }
    })
  )
})

// The account or route is already saved. An unavailable store or an
// interrupted optional setup must not turn it into a failed remote write.
export const offerTrust = Effect.fn("cli.tunnel.offerTrust")(function* (
  id?: string
) {
  if (!(yield* interactiveTrust)) return
  yield* deviceTrust(id, true).pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(
        rows,
        (r) =>
          r.status === "installed"
            ? writeErr(`Trusted ${r.domains.join(", ")} on this device.\n`)
            : r.status === "denied"
              ? writeErr(
                  `Tunnel ${r.id} is denied in Keychain Access. Review its trust settings there.\n`
                )
              : Effect.void,
        { discard: true }
      )
    ),
    Effect.catch((error) =>
      writeErr(
        `Device setup skipped. ${toCommandError(error).message} Run kiln tunnel trust to retry.\n`
      )
    )
  )
})
