import { createHash, timingSafeEqual } from "node:crypto"
import { Clock, Effect, Option, Redacted } from "effect"
import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise"
import { z } from "zod"

import { Database } from "@/effect/database"
import { setInstanceFavoriteEffect } from "@/effect/instance-favorites"
import { ensureWorkspaceEffect } from "@/effect/own-workspaces"
import { runAppEffect } from "@/effect/runtime"
import { advanceSubjectAcrossEnabledRelaysEffect } from "@/lib/authorization-revision"
import { publishRealtimeChange } from "@/lib/realtime-source.server"
import { isAccountVerified } from "@/lib/account-policy"
import { auth } from "@/lib/auth"
import { databasePool } from "@/lib/database"
import { databaseTable, databaseTablePrefix } from "@/lib/database-config"
import { displayNameFromEmail, parseDisplayName } from "@/lib/display-name"
import { emailDeliveryConfig, publicSignupEnabled } from "@/lib/environment"
import { kilnFavorite } from "@/lib/instance-favorites"
import { hearthSettings, readHearthSetting } from "@/lib/settings"

const emailSchema = z.email().transform((value) => value.trim().toLowerCase())
const FIRST_USER_LOCK = `${databaseTablePrefix()}:first-user`
// Named locks are shared by every database on a server and limited to 64
// characters. Hearths in different databases don't share a first user.
const firstUserLockName = "LEFT(SHA2(CONCAT(DATABASE(), '.', ?), 256), 64)"

interface UserCountRow extends RowDataPacket {
  user_count: number
}

interface PendingCredentialRow extends RowDataPacket {
  email: string
  emailVerified: number
  emailVerifiedAt: Date | null
  manuallyVerifiedAt: Date | null
  legacyVerificationRecordedAt: Date | null
  id: string
  name: string
  password: string | null
  role: string | null
}

let configuredSuperUserPromise: Promise<void> | null = null

export async function ensureConfiguredSuperUser(): Promise<void> {
  const email = Option.getOrUndefined(
    readHearthSetting(hearthSettings.superUserEmail)
  )
  const password = Option.getOrUndefined(
    Option.map(
      readHearthSetting(hearthSettings.superUserPassword),
      Redacted.value
    )
  )
  if (!email && !password) return
  if (!email || !password) {
    throw new Error(
      "KILN_SUPER_USER_EMAIL and KILN_SUPER_USER_PASSWORD must be supplied together"
    )
  }
  if (password.length < 12 || password.length > 128) {
    throw new Error("KILN_SUPER_USER_PASSWORD must contain 12–128 characters")
  }

  configuredSuperUserPromise ??= createFirstUser({
    email: emailSchema.parse(email),
    password,
    verified: true,
  }).then(() => undefined)
  await configuredSuperUserPromise
}

export async function installationState(): Promise<{
  setupRequired: boolean
  setupTokenRequired: boolean
}> {
  await ensureConfiguredSuperUser()
  const [rows] = await databasePool.query<Array<UserCountRow>>(
    `SELECT COUNT(*) AS user_count FROM ${databaseTable("user")}`
  )
  const setupRequired = Number(rows[0]?.user_count ?? 0) === 0
  return {
    setupRequired,
    setupTokenRequired: setupRequired && configuredSetupToken() !== null,
  }
}

/**
 * The setup code a Relay that installed Kiln gave Hearth. With one set, only
 * someone holding it, from the Relay's console or the installer's output, can
 * create the first administrator, so publishing a new Hearth doesn't race
 * whoever finds it first.
 */
function configuredSetupToken(): string | null {
  return Option.getOrNull(
    Option.map(readHearthSetting(hearthSettings.setupToken), Redacted.value)
  )
}

function setupTokenMatches(expected: string, provided: string | undefined) {
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(expected), digest(provided?.trim() ?? ""))
}

export async function createInitialAdministrator(input: {
  displayName: string
  email: string
  password: string
  setupToken?: string | undefined
}): Promise<{ email: string; verificationRequired: boolean }> {
  const setupToken = configuredSetupToken()
  if (setupToken && !setupTokenMatches(setupToken, input.setupToken)) {
    throw new Error(
      "That setup code isn't right. Open the setup link the installer printed, or run `kiln-relay platform setup-url` on the Relay."
    )
  }
  const email = emailSchema.parse(input.email)
  const verificationRequired = emailDeliveryConfig() !== null
  const created = await createFirstUser({
    displayName: parseDisplayName(input.displayName),
    email,
    password: input.password,
    verified: !verificationRequired,
  })
  if (!created)
    throw new Error("Kiln has already been set up. Sign in instead.")
  if (verificationRequired) await sendEmailVerificationCode(email)
  return { email, verificationRequired }
}

export async function replacePendingAccountEmail(input: {
  currentEmail: string
  nextEmail: string
  password: string
}): Promise<{ email: string }> {
  const currentEmail = emailSchema.parse(input.currentEmail)
  const nextEmail = emailSchema.parse(input.nextEmail)
  if (currentEmail === nextEmail) {
    await sendEmailVerificationCode(currentEmail)
    return { email: currentEmail }
  }

  await withFirstUserLock(
    "Account setup is busy. Try again in a moment.",
    async (connection) => {
      const [rows] = await connection.query<Array<PendingCredentialRow>>(
        `SELECT auth_user.id, auth_user.email, auth_user.emailVerified,
              auth_user.emailVerifiedAt, auth_user.manuallyVerifiedAt,
              auth_user.legacyVerificationRecordedAt, auth_user.name,
              auth_user.role, auth_account.password
         FROM ${databaseTable("user")} AS auth_user
         JOIN ${databaseTable("account")} AS auth_account
           ON auth_account.userId = auth_user.id
          AND auth_account.providerId = 'credential'
        WHERE auth_user.email = ?
        LIMIT 1`,
        [currentEmail]
      )
      const pending = rows.at(0)
      if (!pending || isAccountVerified(pending)) {
        throw new Error("This pending account can no longer be changed.")
      }
      const [context, { wakeAuthorizationDelivery }] = await Promise.all([
        auth.$context,
        import("@/lib/authorization-delivery"),
      ])
      const ownsAccount = Boolean(
        pending.password &&
        (await context.password.verify({
          password: input.password,
          hash: pending.password,
        }))
      )
      if (!ownsAccount) throw new Error("The account password did not match.")

      const isInitialAdmin = pending.role?.split(",").includes("admin") ?? false
      // Invited identities already exist under their address, so a pending
      // account can only move to a genuinely new address when sign-up is open.
      if (!isInitialAdmin && !publicSignupEnabled()) {
        throw new Error("New account registration is disabled.")
      }

      const [existingRows] = await connection.query<Array<RowDataPacket>>(
        `SELECT id FROM ${databaseTable("user")} WHERE email = ? LIMIT 1`,
        [nextEmail]
      )
      if (existingRows.length)
        throw new Error("That email address is already in use.")

      const change = await runAppEffect(
        "account.pending-email.change",
        replacePendingAccountEmailEffect({
          userId: pending.id,
          currentEmail,
          nextEmail,
          passwordHash: pending.password!,
          role: pending.role,
        })
      )
      for (const relayId of change.relayIds) wakeAuthorizationDelivery(relayId)
      publishRealtimeChange({
        type: "access.changed",
        reauthenticate: true,
        userIds: [pending.id],
      })
      if (change.sessionIds.length)
        publishRealtimeChange({
          type: "session.revoked",
          sessionIds: change.sessionIds,
        })
    }
  )

  await sendEmailVerificationCode(nextEmail)
  return { email: nextEmail }
}

/** Recheck password and verification at the write, after the expensive password proof. */
export function replacePendingAccountEmailEffect(input: {
  userId: string
  currentEmail: string
  nextEmail: string
  passwordHash: string
  role: string | null
}) {
  return Effect.gen(function* () {
    const database = yield* Database
    const now = yield* Clock.currentTimeMillis
    return yield* database.transaction("account.pending-email.change", (tx) =>
      Effect.gen(function* () {
        const changed = yield* tx.execute(
          `UPDATE ${databaseTable("user")} u
           JOIN ${databaseTable("account")} a ON a.userId = u.id AND a.providerId = 'credential'
            SET u.email = ?, u.emailVerified = FALSE, u.updatedAt = ?
          WHERE u.id = ? AND u.email = ? AND a.password = ? AND u.role <=> ?
            AND u.emailVerified = FALSE AND u.emailVerifiedAt IS NULL
            AND u.manuallyVerifiedAt IS NULL AND u.legacyVerificationRecordedAt IS NULL`,
          [
            input.nextEmail,
            new Date(now),
            input.userId,
            input.currentEmail,
            input.passwordHash,
            input.role,
          ]
        )
        if (changed.affectedRows !== 1)
          return yield* Effect.fail(
            new Error("This pending account can no longer be changed.")
          )
        const sessions = yield* tx.queryRows<RowDataPacket & { id: string }>(
          `SELECT id FROM ${databaseTable("session")} WHERE userId = ? FOR UPDATE`,
          [input.userId]
        )
        const revision = yield* advanceSubjectAcrossEnabledRelaysEffect(
          tx,
          input.userId,
          [
            { kind: "subject_relay" },
            ...sessions.map((session) => ({
              kind: "login_session" as const,
              loginSessionId: session.id,
            })),
          ]
        )
        yield* tx.execute(
          `DELETE FROM ${databaseTable("session")} WHERE userId = ?`,
          [input.userId]
        )
        yield* tx.execute(
          `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at) VALUES (?, 'account.pending-email.changed', ?, ?)`,
          [
            input.userId,
            JSON.stringify({
              actorId: input.userId,
              oldEmail: input.currentEmail,
              email: input.nextEmail,
            }),
            now,
          ]
        )
        return {
          ...revision,
          sessionIds: sessions.map((session) => session.id),
        }
      })
    )
  })
}

async function createFirstUser(input: {
  displayName?: string
  email: string
  password: string
  verified: boolean
}): Promise<boolean> {
  return withFirstUserLock(
    "Initial setup is busy. Try again in a moment.",
    async (connection) => {
      const [countRows] = await connection.query<Array<UserCountRow>>(
        `SELECT COUNT(*) AS user_count FROM ${databaseTable("user")}`
      )
      if (Number(countRows[0]?.user_count ?? 0) > 0) return false

      const userId = await createCredentialUser({ ...input, role: "admin" })
      // The first administrator finds Kiln starred in their instance picker,
      // and what Kiln was installed with in their workspace.
      await runAppEffect(
        "account.bootstrap.firstUser",
        Effect.all(
          [
            setInstanceFavoriteEffect(userId, kilnFavorite, true),
            Effect.asVoid(ensureWorkspaceEffect(userId)),
          ].map(
            Effect.catch((cause) =>
              Effect.logWarning(
                "Could not finish setting up the first administrator",
                cause
              )
            )
          )
        )
      )
      return true
    }
  )
}

async function createCredentialUser(input: {
  displayName?: string
  email: string
  password: string
  role: "admin" | "user"
  verified: boolean
}): Promise<string> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* promiseEffect(() => auth.$context)
      const password = yield* promiseEffect(() =>
        context.password.hash(input.password)
      )
      const user = yield* promiseEffect(() =>
        context.internalAdapter.createUser(
          {
            email: input.email,
            emailVerified: false,
            name: input.displayName
              ? parseDisplayName(input.displayName)
              : displayNameFromEmail(input.email),
            role: input.role,
          },
          { method: "email-password" }
        )
      )
      yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        yield* promiseEffect(() =>
          context.internalAdapter.linkAccount({
            accountId: user.id,
            password,
            providerId: "credential",
            userId: user.id,
          })
        )
        yield* promiseEffect(() =>
          databasePool.execute<ResultSetHeader>(
            `UPDATE ${databaseTable("user")}
                SET emailVerified = FALSE, role = ?, manuallyVerifiedAt = ?,
                    statusChangedAt = ?
              WHERE id = ?`,
            [
              input.role,
              input.verified ? new Date(now) : null,
              new Date(now),
              user.id,
            ]
          )
        )
        yield* promiseEffect(() =>
          databasePool.execute(
            `INSERT INTO ${databaseTable("auth_audit")}
               (user_id, event, metadata, created_at)
             VALUES (?, 'account.bootstrap', ?, ?)`,
            [user.id, JSON.stringify({ trustedSetup: input.verified }), now]
          )
        )
      }).pipe(
        Effect.catch((cause) =>
          promiseEffect(() => context.internalAdapter.deleteUser(user.id)).pipe(
            Effect.option,
            Effect.andThen(Effect.fail(cause))
          )
        )
      )
      return user.id
    })
  )
}

function withFirstUserLock<TResult>(
  busyMessage: string,
  use: (connection: PoolConnection) => Promise<TResult>
): Promise<TResult> {
  return Effect.runPromise(
    Effect.acquireUseRelease(
      promiseEffect(async () => ({
        connection: await databasePool.getConnection(),
        locked: false,
      })),
      (resource) =>
        Effect.gen(function* () {
          const [rows] = yield* promiseEffect(() =>
            resource.connection.query<Array<RowDataPacket>>(
              `SELECT GET_LOCK(${firstUserLockName}, 10) AS acquired`,
              [FIRST_USER_LOCK]
            )
          )
          resource.locked = Number(rows[0]?.acquired ?? 0) === 1
          if (!resource.locked)
            return yield* Effect.fail(new Error(busyMessage))
          return yield* promiseEffect(() => use(resource.connection))
        }),
      (resource) =>
        (resource.locked
          ? promiseEffect(() =>
              resource.connection.query(
                `SELECT RELEASE_LOCK(${firstUserLockName})`,
                [FIRST_USER_LOCK]
              )
            )
          : Effect.succeed(undefined)
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              resource.connection.release()
            })
          )
        )
    ).pipe(Effect.uninterruptible)
  )
}

function promiseEffect<TResult>(
  run: () => PromiseLike<TResult>
): Effect.Effect<TResult, unknown> {
  return Effect.tryPromise({ try: run, catch: (cause) => cause })
}

async function sendEmailVerificationCode(email: string): Promise<void> {
  await auth.api.sendVerificationOTP({
    body: { email, type: "email-verification" },
  })
}
