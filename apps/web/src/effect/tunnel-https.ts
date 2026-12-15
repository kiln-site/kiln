import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"
import { Database } from "@/effect/database"
import { CredentialError } from "@/effect/errors"
import { databaseTable as t } from "@/lib/database-config"
import { betterAuthSecrets } from "@/lib/environment"
import {
  createTunnelIssuer,
  tunnelIssuerSchema,
} from "@/lib/tunnel-certificates.server"
import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"

export const tunnelRootEffect = Effect.fn("tunnels.root")(function* (
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<
    RowDataPacket & { https_root: string | null }
  >("tunnel.root", `SELECT https_root FROM ${t("tunnel")} WHERE id=?`, [id])
  return row?.https_root ?? null
})

// Run under the tunnel settings lane. Keep the signing key out of all
// instance snapshots and bind its ciphertext to this tunnel.
export const tunnelIssuerEffect = Effect.fn("tunnels.issuer")(function* (
  id: string
) {
  const db = yield* Database
  const [row] = yield* db.queryRows<
    RowDataPacket & {
      https_issuer_ciphertext: string | null
      https_root: string | null
    }
  >(
    "tunnel.issuer",
    `SELECT https_issuer_ciphertext,https_root FROM ${t("tunnel")} WHERE id=?`,
    [id]
  )
  const purpose = "kiln-tunnel-issuer-" + id
  const failed = () =>
    CredentialError.make({
      operation: "tunnel_issuer",
      cause: new Error("Could not open the tunnel signing key"),
    })
  if (!row) return yield* failed()
  const encrypt = (issuer: typeof tunnelIssuerSchema._output) =>
    Effect.try({
      try: () =>
        encryptWithKeyring(
          JSON.stringify(issuer),
          betterAuthSecrets(),
          purpose
        ),
      catch: failed,
    })
  const ciphertext = row.https_issuer_ciphertext
  if (ciphertext && row.https_root) {
    const { issuer, needsRotation } = yield* Effect.try({
      try: () => {
        const decoded = decryptWithKeyring(
          ciphertext,
          betterAuthSecrets(),
          purpose
        )
        return {
          issuer: tunnelIssuerSchema.parse(JSON.parse(decoded.plaintext)),
          needsRotation: decoded.needsRotation,
        }
      },
      catch: failed,
    })
    if (needsRotation)
      yield* db.execute(
        "tunnel.rotateIssuer",
        `UPDATE ${t("tunnel")} SET https_issuer_ciphertext=? WHERE id=? AND https_issuer_ciphertext=?`,
        [yield* encrypt(issuer), id, ciphertext]
      )
    return issuer
  }
  if (ciphertext || row.https_root) return yield* failed()
  const rows = yield* db.queryRows<RowDataPacket & { domain: string }>(
    "tunnel.domains",
    `SELECT domain FROM ${t("domain")} WHERE provider='tunnel' AND tunnel_id=? ORDER BY position`,
    [id]
  )
  if (!rows.length) return yield* failed()
  const now = yield* Clock.currentTimeMillis
  const { root, issuer } = yield* Effect.tryPromise({
    try: () =>
      createTunnelIssuer(
        id,
        rows.map((r) => r.domain),
        now
      ),
    catch: failed,
  })
  yield* db.execute(
    "tunnel.saveIssuer",
    `UPDATE ${t("tunnel")} SET https_root=?,https_issuer_ciphertext=? WHERE id=? AND https_root IS NULL`,
    [root, yield* encrypt(issuer), id]
  )
  if ((yield* tunnelRootEffect(id)) !== root) return yield* failed()
  return issuer
})
