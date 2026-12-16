import { createPrivateKey, X509Certificate } from "node:crypto"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { Database } from "@/effect/database"
import { CredentialError, InvalidRequestError } from "@/effect/errors"
import { databaseTable as t } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  createHearthRoot,
  createTunnelIssuer,
  requirePrivateSuffixes,
  tunnelIssuerSchema,
  type Issuer,
} from "@/lib/tunnel-certificates.server"
import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"

export const approvalRequired =
  "Ask a platform administrator to approve private HTTPS on this tunnel’s Info page."

// Only administrators can edit a tunnel's suffixes after creation. The
// settings and domain lanes keep approval tied to the list they reviewed.
export const approveTunnelHttpsEffect = Effect.fn("tunnels.approveHttps")(
  function* (id: string) {
    const db = yield* Database
    yield* db.transaction("tunnel.approveHttps", (tx) =>
      Effect.gen(function* () {
        yield* tx.execute(
          `UPDATE ${t("tunnel")} SET https_approved=1 WHERE id=?`,
          [id]
        )
        // The due time is part of the DNS worker's durable operation key.
        yield* tx.execute(
          `UPDATE ${t("tunnel_gateway")} SET dns_pending=1, dns_next_attempt_at=? WHERE tunnel_id=?`,
          [yield* Clock.currentTimeMillis, id]
        )
      })
    )
  }
)

const purpose = "kiln-hearth-https-root"
const failed = () =>
  CredentialError.make({
    operation: "tunnel_issuer",
    cause: new Error("Could not open the private HTTPS signing identity"),
  })
const encrypt = (value: string, context: string) =>
  Effect.try({
    try: () => encryptWithKeyring(value, betterAuthSecrets(), context),
    catch: failed,
  })

// Read paths never create an authority or fetch a private key. The caller
// checks access to the tunnel through which this device is enrolling.
export const hearthRootEffect = Effect.fn("tunnels.root")(function* () {
  const db = yield* Database
  const [row] = yield* db.queryRows<RowDataPacket & { certificate: string }>(
    "tunnel.root",
    `SELECT certificate FROM ${t("hearth_https")} WHERE id=1`
  )
  return row?.certificate ?? null
})

// Different tunnel settings lanes can enable HTTPS at once. Only the
// winning insert supplies the signing identity, even for losing writers.
const hearthIdentity = Effect.fn("tunnels.identity")(function* (now: number) {
  const db = yield* Database
  const read = db.queryRows<
    RowDataPacket & { certificate: string; key_ciphertext: string }
  >(
    "tunnel.identity",
    `SELECT certificate,key_ciphertext FROM ${t("hearth_https")} WHERE id=1`
  )
  const [existing] = yield* read
  if (existing) return existing
  const root = yield* Effect.tryPromise({
    try: () => createHearthRoot(now),
    catch: failed,
  })
  yield* db.execute(
    "tunnel.createRoot",
    `INSERT INTO ${t("hearth_https")} (id,certificate,key_ciphertext) VALUES (1,?,?)
       ON DUPLICATE KEY UPDATE id=1`,
    [root.certificate, yield* encrypt(root.privateKey, purpose)]
  )
  const [winner] = yield* read
  if (!winner) return yield* failed()
  return winner
})

// Under the tunnel settings lane. Reuse intermediates across DNS writes
// so adding a TLD doesn't replace the proxies for unrelated services.
export const tunnelIssuersEffect = Effect.fn("tunnels.issuers")(function* (
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<
    RowDataPacket & {
      https_approved: number
      https_issuer_ciphertext: string | null
      https_root: string | null
    }
  >(
    "tunnel.issuer",
    `SELECT https_approved,https_issuer_ciphertext,https_root FROM ${t("tunnel")} WHERE id=?`,
    [id]
  )
  if (!row) return yield* failed()
  if (!row.https_approved)
    return yield* new InvalidRequestError({ message: approvalRequired })
  const rows = yield* db.queryRows<
    RowDataPacket & { domain: string; tunnel_id: string }
  >(
    "tunnel.domains",
    `SELECT domain,tunnel_id FROM ${t("domain")} WHERE provider='tunnel'`
  )
  const domains = rows.filter((r) => r.tunnel_id === id).map((r) => r.domain)
  yield* Effect.try({
    try: () => requirePrivateSuffixes(domains),
    catch: (cause) => (cause instanceof InvalidRequestError ? cause : failed()),
  })
  // Pre-upgrade tunnels could own overlapping suffixes on separate tailnets.
  // Never let one issue names in another's namespace under the shared root.
  for (const domain of domains) {
    if (
      rows.some(
        (r) =>
          r.tunnel_id !== id &&
          (domain === r.domain ||
            domain.endsWith("." + r.domain) ||
            r.domain.endsWith("." + domain))
      )
    ) {
      return yield* new InvalidRequestError({
        message: `.${domain} overlaps another tunnel's TLD. Ask an administrator to resolve the overlap before using private HTTPS.`,
      })
    }
  }
  const now = yield* Clock.currentTimeMillis
  const root = yield* hearthIdentity(now)
  const context = "kiln-hearth-issuers-" + id
  const issuers = new Map<string, Issuer>()
  let dirty = row.https_root !== root.certificate
  if (!dirty) {
    const decoded = yield* Effect.try({
      try: () => {
        const data = decryptWithKeyring(
          row.https_issuer_ciphertext ?? "",
          betterAuthSecrets(),
          context
        )
        return {
          values: tunnelIssuerSchema.array().parse(JSON.parse(data.plaintext)),
          rotate: data.needsRotation,
        }
      },
      catch: failed,
    })
    dirty = decoded.rotate
    for (const issuer of decoded.values) {
      if (domains.includes(issuer.domain)) issuers.set(issuer.domain, issuer)
      else dirty = true
    }
  }
  const missing = domains.filter((domain) => !issuers.has(domain))
  if (missing.length || dirty) {
    const key = yield* Effect.try({
      try: () => {
        const decoded = decryptWithKeyring(
          root.key_ciphertext,
          betterAuthSecrets(),
          purpose
        )
        const cert = new X509Certificate(root.certificate)
        if (
          !cert.ca ||
          !cert.verify(cert.publicKey) ||
          !cert.checkPrivateKey(createPrivateKey(decoded.plaintext))
        )
          throw new Error("Mismatched Hearth identity")
        return decoded
      },
      catch: failed,
    })
    if (key.needsRotation)
      yield* db.execute(
        "tunnel.rotateRoot",
        `UPDATE ${t("hearth_https")} SET key_ciphertext=? WHERE id=1 AND key_ciphertext=?`,
        [yield* encrypt(key.plaintext, purpose), root.key_ciphertext]
      )
    for (const domain of missing)
      issuers.set(
        domain,
        yield* Effect.tryPromise({
          try: () =>
            createTunnelIssuer(id, domain, now, {
              certificate: root.certificate,
              privateKey: key.plaintext,
            }),
          catch: failed,
        })
      )
    dirty = true
  }
  if (dirty)
    yield* db.execute(
      "tunnel.saveIssuer",
      `UPDATE ${t("tunnel")} SET https_root=?,https_issuer_ciphertext=? WHERE id=?`,
      [
        root.certificate,
        yield* encrypt(JSON.stringify([...issuers.values()]), context),
        id,
      ]
    )
  return issuers
})
