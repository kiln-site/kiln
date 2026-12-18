import { matchingPolicies } from "./security-policies"
import { effectiveRules } from "@/lib/security-policies"
import { createHash, randomBytes, randomUUID } from "node:crypto"

import {
  cliAccessTokenPrefix,
  cliLoginSessionId,
  couldBeCliAccessToken,
  type CliAccessDuration,
  type CliAccessMode,
  type CliDeviceCodeResponse,
  type CliDeviceTokenResponse,
} from "@workspace/contracts"
import { Clock, Effect } from "effect"
import type { RowDataPacket } from "mysql2/promise"

import { decryptWithKeyring, encryptWithKeyring } from "../../keyring.mjs"
import { Database } from "@/effect/database"
import { CliAccessError } from "@/effect/errors"
import { isAccountEnabled, isAccountVerified } from "@/lib/account-policy"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { databaseTable } from "@/lib/database-config"
import { resolveDisplayName } from "@/lib/display-name"
import {
  advanceAuthorizationRevisionEffect,
  enabledRelayTargetsEffect,
} from "@/lib/authorization-revision"
import { betterAuthSecrets, cliDefaultAccessDays } from "@/lib/environment"
import type { PlatformRole } from "@/lib/permissions"

const DEVICE_CODE_TTL_MS = 10 * 60_000
const DEVICE_POLL_INTERVAL_SECONDS = 3
const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const TOKEN_ENCRYPTION_PURPOSE = "cli-device-access-token"

interface CliDeviceRow extends RowDataPacket {
  access_mode: CliAccessMode | null
  account_email?: string | null
  account_name?: string | null
  authorized_at: number | null
  client_name: string
  credential_expires_at: number | null
  credential_id: string | null
  expires_at: number
  last_polled_at: number | null
  status: "approved" | "denied" | "pending"
  token_ciphertext: string | null
  user_id: string | null
}

interface CliCredentialRow extends RowDataPacket {
  access_mode: CliAccessMode
  created_at: number
  expires_at: number | null
  id: string
  last_used_at: number | null
  name: string
  revoked_at: number | null
  user_id: string
}

interface CliPrincipalRow extends CliCredentialRow {
  status: "enabled" | "disabled"
  statusExpiresAt: Date | null
  emailVerifiedAt: Date | null
  manuallyVerifiedAt: Date | null
  legacyVerificationRecordedAt: Date | null
  email: string
  email_verified: number | boolean
  role: string | null
  two_factor_enabled: number | boolean | null
  user_name: string
}

export interface CliPrincipal {
  credentialId: string
  mode: CliAccessMode
  user: AuthenticatedUser
}

export interface CliCredentialSummary {
  active: boolean
  createdAt: string
  expiresAt: string | null
  id: string
  lastUsedAt: string | null
  mode: CliAccessMode
  name: string
  revokedAt: string | null
}

export interface CliAuthorizationRequest {
  expiresAt: string
  name: string
  userCode: string
}

function cliPlatformRole(role: string | null): PlatformRole {
  return role === "admin" || role === "relay_creator" ? role : "user"
}

export const issueCliDeviceCodeEffect = Effect.fn("cli.device.issue")(
  function* (input: {
    accountHint?: string
    baseUrl: URL
    ipAddress: string | null
    name: string
    userAgent: string | null
  }) {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const recent = yield* database.queryRows<{ total: number } & RowDataPacket>(
      "cli.device.rateLimit",
      `SELECT COUNT(*) AS total
         FROM ${databaseTable("auth_audit")}
        WHERE event = 'cli.device.requested'
          AND ip_address <=> ?
          AND created_at >= ?`,
      [input.ipAddress, now - 60_000]
    )
    if (Number(recent[0]?.total ?? 0) >= 10) {
      return yield* CliAccessError.make({
        code: "rate_limited",
        message: "Too many CLI authorization requests. Try again shortly.",
        retryable: true,
      })
    }

    const deviceCode = randomBytes(32).toString("base64url")
    const userCode = generateUserCode()
    const expiresAt = now + DEVICE_CODE_TTL_MS
    yield* database.transaction("cli.device.issue", (transaction) =>
      Effect.gen(function* () {
        yield* transaction.execute(
          `DELETE FROM ${databaseTable("cli_device")}
            WHERE expires_at < ?`,
          [now - 24 * 60 * 60_000]
        )
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("cli_device")}
             (id, device_code_hash, user_code_hash, client_name, expires_at,
              created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            randomUUID(),
            digest(deviceCode),
            digest(normalizeUserCode(userCode)),
            input.name,
            expiresAt,
            now,
          ]
        )
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("auth_audit")}
             (user_id, event, ip_address, user_agent, metadata, created_at)
           VALUES (NULL, 'cli.device.requested', ?, ?, ?, ?)`,
          [
            input.ipAddress,
            input.userAgent,
            JSON.stringify({ name: input.name }),
            now,
          ]
        )
      })
    )

    const verificationUri = new URL("/cli/authorize", input.baseUrl)
    const verificationUriComplete = new URL(verificationUri)
    verificationUriComplete.searchParams.set("code", userCode)
    // Only the page reads it, to choose that account first: the link goes
    // to whoever signs in, whichever account they pick.
    if (input.accountHint) {
      verificationUriComplete.searchParams.set("account", input.accountHint)
    }
    return {
      deviceCode,
      expiresAt: new Date(expiresAt).toISOString(),
      interval: DEVICE_POLL_INTERVAL_SECONDS,
      userCode,
      verificationUri: verificationUri.toString(),
      verificationUriComplete: verificationUriComplete.toString(),
    } satisfies CliDeviceCodeResponse
  }
)

export const inspectCliAuthorizationEffect = Effect.fn("cli.device.inspect")(
  function* (userCode: string) {
    const database = yield* Database
    const normalized = normalizeUserCode(userCode)
    if (!isUserCode(normalized)) {
      return yield* invalidGrant("The CLI authorization code is invalid.")
    }
    const rows = yield* database.queryRows<CliDeviceRow>(
      "cli.device.inspect",
      `SELECT client_name, expires_at, status, access_mode, authorized_at,
            credential_expires_at, credential_id, last_polled_at,
            token_ciphertext, user_id
       FROM ${databaseTable("cli_device")}
      WHERE user_code_hash = ?
      LIMIT 1`,
      [digest(normalized)]
    )
    const request = rows[0]
    const now = yield* Clock.currentTimeMillis
    if (!request || request.expires_at <= now) {
      return yield* invalidGrant("The CLI authorization code has expired.")
    }
    if (request.status !== "pending") {
      return yield* CliAccessError.make({
        code: "conflict",
        message: `This CLI authorization request was already ${request.status}.`,
        retryable: false,
      })
    }
    return {
      expiresAt: new Date(request.expires_at).toISOString(),
      name: request.client_name,
      userCode: formatUserCode(normalized),
    } satisfies CliAuthorizationRequest
  }
)

export const approveCliAuthorizationEffect = Effect.fn("cli.device.approve")(
  function* (input: {
    duration: CliAccessDuration | number
    mode: CliAccessMode
    user: AuthenticatedUser
    userCode: string
  }) {
    if (!isAccountEnabled(input.user) || !isAccountVerified(input.user)) {
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "An enabled, verified account is required.",
        retryable: false,
      })
    }
    if (input.user.isDevelopmentBypass) {
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "Sign in with a persisted account before linking a CLI.",
        retryable: false,
      })
    }
    if (input.duration === "indefinite" && input.mode !== "read_only") {
      return yield* CliAccessError.make({
        code: "invalid_request",
        message: "Indefinite CLI access must be read-only.",
        retryable: false,
      })
    }
    const normalized = normalizeUserCode(input.userCode)
    if (!isUserCode(normalized)) {
      return yield* invalidGrant("The CLI authorization code is invalid.")
    }

    const database = yield* Database
    const credentialId = randomUUID()
    const accessToken = `${cliAccessTokenPrefix}${randomBytes(32).toString("base64url")}`
    const now = yield* Clock.currentTimeMillis
    const limit =
      input.mode === "full_access"
        ? effectiveRules(yield* matchingPolicies(input.user.id)).cliHours
        : null
    // A custom maximum shown at approval can change before submission.
    // Never let a stale selection extend the duration allowed for this account.
    if (
      typeof input.duration === "number" &&
      (!limit || input.duration !== limit)
    ) {
      return yield* invalidGrant(
        "The CLI write limit changed. Refresh before approving."
      )
    }
    const requestedExpiry =
      typeof input.duration === "number"
        ? now + input.duration * 3600000
        : expirationForDuration(input.duration, now)
    const credentialExpiresAt =
      limit && requestedExpiry
        ? Math.min(requestedExpiry, now + limit * 3600000)
        : requestedExpiry
    yield* database.transaction("cli.device.approve", (transaction) =>
      Effect.gen(function* () {
        const rows = yield* transaction.queryRows<CliDeviceRow>(
          `SELECT client_name, expires_at, status, access_mode, authorized_at,
                credential_expires_at, credential_id, last_polled_at,
                token_ciphertext, user_id
           FROM ${databaseTable("cli_device")}
          WHERE user_code_hash = ?
          LIMIT 1
          FOR UPDATE`,
          [digest(normalized)]
        )
        const request = rows[0]
        if (!request || request.expires_at <= now) {
          return yield* invalidGrant("The CLI authorization code has expired.")
        }
        if (request.status !== "pending") {
          return yield* CliAccessError.make({
            code: "conflict",
            message: `This CLI authorization request was already ${request.status}.`,
            retryable: false,
          })
        }

        yield* transaction.execute(
          `INSERT INTO ${databaseTable("cli_credential")}
           (id, user_id, name, token_hash, access_mode, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            credentialId,
            input.user.id,
            request.client_name,
            digest(accessToken),
            input.mode,
            credentialExpiresAt,
            now,
          ]
        )
        yield* transaction.execute(
          `UPDATE ${databaseTable("cli_device")}
            SET status = 'approved', user_id = ?, credential_id = ?,
                token_ciphertext = ?, access_mode = ?,
                credential_expires_at = ?, authorized_at = ?
          WHERE user_code_hash = ?`,
          [
            input.user.id,
            credentialId,
            encryptWithKeyring(
              accessToken,
              betterAuthSecrets(),
              TOKEN_ENCRYPTION_PURPOSE
            ),
            input.mode,
            credentialExpiresAt,
            now,
            digest(normalized),
          ]
        )
        yield* transaction.execute(
          `INSERT INTO ${databaseTable("auth_audit")}
           (user_id, event, metadata, created_at)
         VALUES (?, 'cli.credential.created', ?, ?)`,
          [
            input.user.id,
            JSON.stringify({
              credentialId,
              duration: input.duration,
              mode: input.mode,
              name: request.client_name,
            }),
            now,
          ]
        )
      })
    )
    return { approved: true as const, credentialId }
  }
)

/**
 * The authorization request a code names, by its ID, if there is one. Its
 * code and the code's hash stay out of lane keys, which reach the logs.
 */
export const cliDeviceRequestIdEffect = Effect.fnUntraced(function* (
  userCode: string
) {
  const normalized = normalizeUserCode(userCode)
  if (!isUserCode(normalized)) return null
  const database = yield* Database
  const rows = yield* database.queryRows<RowDataPacket & { id: string }>(
    "cli.device.find",
    `SELECT id FROM ${databaseTable("cli_device")}
      WHERE user_code_hash = ?
      LIMIT 1`,
    [digest(normalized)]
  )
  return rows[0]?.id ?? null
})

export const denyCliAuthorizationEffect = Effect.fn("cli.device.deny")(
  function* (input: { user: AuthenticatedUser; userCode: string }) {
    if (input.user.isDevelopmentBypass) {
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "Sign in with a persisted account before managing CLIs.",
        retryable: false,
      })
    }
    const normalized = normalizeUserCode(input.userCode)
    if (!isUserCode(normalized)) {
      return yield* invalidGrant("The CLI authorization code is invalid.")
    }
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.execute(
      "cli.device.deny",
      `UPDATE ${databaseTable("cli_device")}
          SET status = 'denied', user_id = ?, authorized_at = ?
        WHERE user_code_hash = ?
          AND status = 'pending'
          AND expires_at > ?`,
      [input.user.id, now, digest(normalized), now]
    )
    if (result.affectedRows !== 1) {
      return yield* invalidGrant(
        "The CLI authorization code is invalid or no longer pending."
      )
    }
    return { denied: true as const }
  }
)

export const pollCliDeviceTokenEffect = Effect.fn("cli.device.poll")(function* (
  deviceCode: string
) {
  const database = yield* Database
  const rows = yield* database.queryRows<CliDeviceRow>(
    "cli.device.poll",
    `SELECT device.client_name, device.expires_at, device.status,
              device.access_mode, device.authorized_at,
              credential.expires_at AS credential_expires_at, device.credential_id,
              device.last_polled_at, device.token_ciphertext, device.user_id,
              account.email AS account_email, account.name AS account_name
         FROM ${databaseTable("cli_device")} device
         LEFT JOIN ${databaseTable("cli_credential")} credential
           ON credential.id = device.credential_id
         LEFT JOIN ${databaseTable("user")} account
           ON account.id = device.user_id
        WHERE device.device_code_hash = ?
        LIMIT 1`,
    [digest(deviceCode)]
  )
  const request = rows[0]
  if (!request) return yield* invalidGrant("The device code is invalid.")
  const now = yield* Clock.currentTimeMillis
  if (request.expires_at <= now) {
    return yield* CliAccessError.make({
      code: "expired_token",
      message: "The CLI authorization request expired.",
      retryable: false,
    })
  }
  if (
    request.last_polled_at !== null &&
    now - request.last_polled_at < DEVICE_POLL_INTERVAL_SECONDS * 1_000 - 250
  ) {
    return yield* CliAccessError.make({
      code: "slow_down",
      message: "The CLI is polling too quickly.",
      retryable: true,
    })
  }
  yield* database.execute(
    "cli.device.touch",
    `UPDATE ${databaseTable("cli_device")}
          SET last_polled_at = ?
        WHERE device_code_hash = ?`,
    [now, digest(deviceCode)]
  )
  if (request.status === "pending") {
    return yield* CliAccessError.make({
      code: "authorization_pending",
      message: "Waiting for browser authorization.",
      retryable: true,
    })
  }
  if (request.status === "denied") {
    return yield* CliAccessError.make({
      code: "access_denied",
      message: "CLI access was denied.",
      retryable: false,
    })
  }
  if (
    !request.credential_id ||
    !request.access_mode ||
    !request.account_email
  ) {
    return yield* CliAccessError.make({
      code: "unexpected_error",
      message: "The approved CLI credential is incomplete.",
      retryable: false,
    })
  }
  if (!request.token_ciphertext) {
    return yield* invalidGrant(
      "This CLI credential was already delivered to the requesting device."
    )
  }
  const tokenCiphertext = request.token_ciphertext
  const accessToken = yield* Effect.try({
    try: () =>
      decryptWithKeyring(
        tokenCiphertext,
        betterAuthSecrets(),
        TOKEN_ENCRYPTION_PURPOSE
      ).plaintext,
    catch: (cause) =>
      CliAccessError.make({
        code: "unexpected_error",
        message: "The CLI credential could not be delivered.",
        retryable: false,
        cause,
      }),
  })
  const consumed = yield* database.execute(
    "cli.device.consume",
    `UPDATE ${databaseTable("cli_device")}
        SET token_ciphertext = NULL
      WHERE device_code_hash = ?
        AND token_ciphertext = ?`,
    [digest(deviceCode), tokenCiphertext]
  )
  if (consumed.affectedRows !== 1) {
    return yield* invalidGrant(
      "This CLI credential was already delivered to the requesting device."
    )
  }
  return {
    accessToken,
    account: {
      email: request.account_email,
      name: resolveDisplayName(request.account_name, request.account_email),
    },
    credential: {
      expiresAt: isoOrNull(request.credential_expires_at),
      id: request.credential_id,
      mode: request.access_mode,
      name: request.client_name,
    },
    tokenType: "Bearer" as const,
  } satisfies CliDeviceTokenResponse
})

export const authenticateCliTokenEffect = Effect.fn("cli.token.authenticate")(
  function* (accessToken: string) {
    if (!couldBeCliAccessToken(accessToken)) {
      return yield* authenticationRequired()
    }
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const rows = yield* database.queryRows<CliPrincipalRow>(
      "cli.token.authenticate",
      `SELECT credential.id, credential.user_id, credential.name,
              credential.access_mode, credential.expires_at,
              credential.last_used_at, credential.revoked_at,
              credential.created_at, user.email, user.name AS user_name,
              user.emailVerified AS email_verified, user.role, user.status,
              user.statusExpiresAt, user.emailVerifiedAt, user.manuallyVerifiedAt,
              user.legacyVerificationRecordedAt,
              user.twoFactorEnabled AS two_factor_enabled
         FROM ${databaseTable("cli_credential")} credential
         JOIN ${databaseTable("user")} user ON user.id = credential.user_id
        WHERE credential.token_hash = ?
          AND credential.revoked_at IS NULL
          AND (credential.expires_at IS NULL OR credential.expires_at > ?)
        LIMIT 1`,
      [digest(accessToken), now]
    )
    const credential = rows[0]
    if (!credential) {
      return yield* authenticationRequired()
    }
    if (
      !isAccountEnabled(credential) ||
      !isAccountVerified({
        ...credential,
        emailVerified: Boolean(credential.email_verified),
      })
    ) {
      // Deny resource use without revoking the stored credential. Re-enabling
      // the account restores access from its current assignments.
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "An enabled, verified account is required.",
        retryable: false,
      })
    }
    yield* database.execute(
      "cli.token.touch",
      `UPDATE ${databaseTable("cli_credential")}
          SET last_used_at = ?
        WHERE id = ?
          AND (last_used_at IS NULL OR last_used_at < ?)`,
      [now, credential.id, now - 5 * 60_000]
    )
    return {
      credentialId: credential.id,
      mode: credential.access_mode,
      user: {
        status: isAccountEnabled(credential) ? "enabled" : "disabled",
        statusExpiresAt: credential.statusExpiresAt?.toISOString() ?? null,
        emailVerifiedAt: credential.emailVerifiedAt?.toISOString() ?? null,
        manuallyVerifiedAt:
          credential.manuallyVerifiedAt?.toISOString() ?? null,
        legacyVerificationRecordedAt:
          credential.legacyVerificationRecordedAt?.toISOString() ?? null,
        email: credential.email,
        emailVerified: Boolean(credential.email_verified),
        id: credential.user_id,
        isDevelopmentBypass: false,
        name: credential.user_name,
        role: cliPlatformRole(credential.role),
        twoFactorEnabled: Boolean(credential.two_factor_enabled),
      },
    } satisfies CliPrincipal
  }
)

export const listCliCredentialsEffect = Effect.fn("cli.credentials.list")(
  function* (user: AuthenticatedUser) {
    if (user.isDevelopmentBypass) return []
    const database = yield* Database
    const rows = yield* database.queryRows<CliCredentialRow>(
      "cli.credentials.list",
      `SELECT id, user_id, name, access_mode, expires_at, last_used_at,
              revoked_at, created_at
         FROM ${databaseTable("cli_credential")}
        WHERE user_id = ?
        ORDER BY created_at DESC`,
      [user.id]
    )
    const now = yield* Clock.currentTimeMillis
    return rows.map((row) => cliCredentialSummary(row, now))
  }
)

export const revokeCliCredentialEffect = Effect.fn("cli.credentials.revoke")(
  function* (input: { credentialId: string; user: AuthenticatedUser }) {
    if (input.user.isDevelopmentBypass) {
      return yield* CliAccessError.make({
        code: "forbidden",
        message: "Development bypass does not own CLI credentials.",
        retryable: false,
      })
    }
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    const result = yield* database.transaction(
      "cli.credentials.revoke",
      (transaction) =>
        Effect.gen(function* () {
          const updated = yield* transaction.execute(
            `UPDATE ${databaseTable("cli_credential")}
                SET revoked_at = ?
              WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
            [now, input.credentialId, input.user.id]
          )
          if (updated.affectedRows === 1) {
            yield* transaction.execute(
              `INSERT INTO ${databaseTable("auth_audit")}
                 (user_id, event, metadata, created_at)
               VALUES (?, 'cli.credential.revoked', ?, ?)`,
              [
                input.user.id,
                JSON.stringify({ credentialId: input.credentialId }),
                now,
              ]
            )
            const targets = yield* enabledRelayTargetsEffect(transaction, {
              kind: "login_session",
              loginSessionId: cliLoginSessionId(input.credentialId),
            })
            const change = yield* advanceAuthorizationRevisionEffect(
              transaction,
              {
                targets,
                userId: input.user.id,
              }
            )
            return { affectedRows: updated.affectedRows, change }
          }
          return { affectedRows: updated.affectedRows, change: null }
        })
    )
    if (result.affectedRows !== 1) {
      return yield* CliAccessError.make({
        code: "not_found",
        message: "The CLI credential was not found or is already unlinked.",
        retryable: false,
      })
    }
    if (result.change) {
      yield* Effect.promise(async () => {
        const { wakeAuthorizationDelivery } =
          await import("@/lib/authorization-delivery")
        for (const relayId of result.change.relayIds) {
          wakeAuthorizationDelivery(relayId)
        }
      })
    }
    return { revoked: true as const }
  }
)

function cliCredentialSummary(
  row: CliCredentialRow,
  now: number
): CliCredentialSummary {
  return {
    active:
      row.revoked_at === null &&
      (row.expires_at === null || row.expires_at > now),
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: isoOrNull(row.expires_at),
    id: row.id,
    lastUsedAt: isoOrNull(row.last_used_at),
    mode: row.access_mode,
    name: row.name,
    revokedAt: isoOrNull(row.revoked_at),
  }
}

function isoOrNull(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString()
}

function expirationForDuration(
  duration: CliAccessDuration,
  now: number
): number | null {
  if (duration === "indefinite") return null
  const durationMs =
    duration === "1h"
      ? 60 * 60_000
      : duration === "1d"
        ? 24 * 60 * 60_000
        : duration === "1w"
          ? 7 * 24 * 60 * 60_000
          : cliDefaultAccessDays() * 24 * 60 * 60_000
  return now + durationMs
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function normalizeUserCode(value: string): string {
  return value.trim().replace(/-/gu, "").toUpperCase()
}

function isUserCode(value: string): boolean {
  return /^[A-Z2-9]{8}$/u.test(value)
}

function formatUserCode(value: string): string {
  return `${value.slice(0, 4)}-${value.slice(4)}`
}

function generateUserCode(): string {
  const bytes = randomBytes(8)
  const code = Array.from(bytes, (byte) =>
    USER_CODE_ALPHABET.charAt(byte % USER_CODE_ALPHABET.length)
  ).join("")
  return formatUserCode(code)
}

function invalidGrant(message: string) {
  return CliAccessError.make({
    code: "invalid_grant",
    message,
    retryable: false,
  })
}

function authenticationRequired() {
  return CliAccessError.make({
    code: "authentication_required",
    message: "Run `kiln login` or provide KILN_TOKEN.",
    retryable: false,
  })
}
