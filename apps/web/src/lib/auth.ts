import { createHash } from "node:crypto"

import { passkey } from "@better-auth/passkey"
import { betterAuth } from "better-auth"
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api"
import { admin } from "better-auth/plugins/admin"
import { emailOTP } from "better-auth/plugins/email-otp"
import { multiSession } from "better-auth/plugins/multi-session"
import { twoFactor } from "better-auth/plugins/two-factor"
import { tanstackStartCookies } from "better-auth/tanstack-start"
import type { RowDataPacket } from "mysql2/promise"
import { Effect } from "effect"

import { sendEmail } from "@/effect/email"
import { forkAppEffect, reportAppError, runAppEffect } from "@/effect/runtime"
import { isAccountVerified } from "@/lib/account-policy"
import { AuthCodeEmail } from "@/emails/auth-code-email"
import { databasePool } from "@/lib/database"
import { databaseTable, databaseTableName } from "@/lib/database-config"
import { developmentBypassUserId } from "@/lib/development-bypass"
import { developmentSignIn } from "@/lib/development-sign-in"
import { parseDisplayName } from "@/lib/display-name"
import {
  betterAuthSecrets,
  betterAuthUrl,
  emailDeliveryConfig,
  kilnPublicUrl,
  parseTrustedOrigins,
  publicSignupEnabled,
} from "@/lib/environment"
import { passwordConfirmation } from "@/lib/password-confirmation"
import { browserAccountMemory } from "@/lib/browser-account-memory"
import {
  accountChangedMessage,
  maximumBrowserAccounts,
  renderedAccountHeader,
} from "@/lib/browser-accounts"
import { publishRealtimeChange } from "@/lib/realtime-source.server"

const publicUrl = kilnPublicUrl()
const authUrl = betterAuthUrl()
const signupTrustedWithoutDelivery = () =>
  emailDeliveryConfig() === null && publicSignupEnabled()

// Nobody is in no workspace (docs/workspaces.md). Their account is kept
// either way.
async function giveWorkspace(userId: string) {
  const { ensureWorkspaceEffect } = await import("@/effect/own-workspaces")
  const { announceOwnWorkspaceEffect } =
    await import("@/lib/workspace-changes.server")
  await runAppEffect(
    "account.workspace",
    ensureWorkspaceEffect(userId).pipe(
      Effect.flatMap((made) =>
        made ? announceOwnWorkspaceEffect(userId) : Effect.void
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not give someone a workspace", cause)
      )
    )
  )
}

// Their own workspace is called after them until it's given a name.
async function announceName(userId: string) {
  const { announceOwnWorkspaceEffect } =
    await import("@/lib/workspace-changes.server")
  await runAppEffect("account.name", announceOwnWorkspaceEffect(userId))
}

export const auth = betterAuth({
  appName: "Kiln",
  baseURL: authUrl.origin,
  secrets: betterAuthSecrets(),
  database: databasePool,
  user: {
    modelName: databaseTableName("user"),
    additionalFields: {
      status: { type: "string", defaultValue: "enabled", input: false },
      statusChangedAt: { type: "date", required: false, input: false },
      statusChangedBy: { type: "string", required: false, input: false },
      statusReason: { type: "string", required: false, input: false },
      statusExpiresAt: { type: "date", required: false, input: false },
      emailVerifiedAt: { type: "date", required: false, input: false },
      manuallyVerifiedAt: { type: "date", required: false, input: false },
      manuallyVerifiedBy: { type: "string", required: false, input: false },
      legacyVerificationRecordedAt: {
        type: "date",
        required: false,
        input: false,
      },
    },
  },
  session: {
    modelName: databaseTableName("session"),
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    freshAge: 60 * 60,
  },
  account: { modelName: databaseTableName("account") },
  verification: { modelName: databaseTableName("verification") },
  emailAndPassword: {
    enabled: true,
    autoSignIn: false,
    requireEmailVerification: false,
    minPasswordLength: 12,
    maxPasswordLength: 128,
    resetPasswordTokenExpiresIn: 60 * 30,
    revokeSessionsOnPasswordReset: true,
    customSyntheticUser: ({ coreFields, additionalFields, id }) => ({
      ...coreFields,
      role: "user",
      banned: false,
      banReason: null,
      banExpires: null,
      ...additionalFields,
      id,
    }),
  },
  emailVerification: {
    // Better Auth reads this once, as Hearth loads, and email can be set up
    // later. `sendVerificationOTP` sends nothing while it isn't.
    sendOnSignUp: true,
    autoSignInAfterVerification: false,
    expiresIn: 60 * 10,
  },
  databaseHooks: {
    session: {
      create: {
        // In case it failed as their account was made.
        after: (session) => giveWorkspace(session.userId),
      },
      delete: {
        before: async (session) => {
          await recordBetterAuthAuthorizationChange(session.userId, [
            { kind: "login_session", loginSessionId: session.id },
          ])
        },
        after: async (session) => {
          publishRealtimeChange({
            sessionIds: [session.id],
            type: "session.revoked",
          })
          // A second revision closes capabilities issued after the durable
          // pre-delete intent but before Better Auth committed the deletion.
          await recordBetterAuthAuthorizationChange(session.userId, [
            { kind: "login_session", loginSessionId: session.id },
          ])
        },
      },
    },
    user: {
      create: {
        before: async (user) => {
          const name = parseDisplayName(user.name)
          const now = new Date()
          return {
            data: {
              ...user,
              name,
              status: "enabled",
              statusChangedAt: now,
              // Without email delivery nobody can prove a mailbox, so an
              // operator who enables public sign-up is trusting registrants.
              // Record that as explicit manual trust rather than leaving
              // self-hosted accounts permanently unverified.
              ...(signupTrustedWithoutDelivery()
                ? { manuallyVerifiedAt: now, manuallyVerifiedBy: null }
                : {}),
            },
          }
        },
        after: async (user) => {
          // The first administrator gets theirs once they're set up as one.
          if (user.role !== "admin") await giveWorkspace(user.id)
          if (!signupTrustedWithoutDelivery()) return
          await databasePool.execute(
            `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at)
             VALUES (?, 'account.manually-verified', ?, ?)`,
            [
              user.id,
              JSON.stringify({
                actorId: null,
                reason: "public-signup-without-email-delivery",
              }),
              Date.now(),
            ]
          )
        },
      },
      update: {
        before: async (user) => ({
          data: {
            ...user,
            ...(typeof user.name === "string"
              ? { name: parseDisplayName(user.name) }
              : {}),
            ...(typeof user.email === "string"
              ? {
                  emailVerifiedAt: null,
                  manuallyVerifiedAt: null,
                  manuallyVerifiedBy: null,
                  legacyVerificationRecordedAt: null,
                }
              : {}),
            ...(user.emailVerified === true
              ? { emailVerifiedAt: new Date() }
              : {}),
            ...(user.emailVerified === false ? { emailVerifiedAt: null } : {}),
          },
        }),
        after: async (user, context) => {
          await recordBetterAuthAuthorizationChange(user.id, [
            { kind: "subject_relay" },
          ])
          if (
            context &&
            [
              "/email-otp/verify-email",
              "/verify-email",
              "/email-otp/change-email",
            ].includes(context.path ?? "")
          ) {
            await databasePool.execute(
              `INSERT INTO ${databaseTable("auth_audit")} (user_id, event, metadata, created_at)
               VALUES (?, 'account.email-verified', ?, ?)`,
              [
                user.id,
                JSON.stringify({ actorId: user.id, email: user.email }),
                Date.now(),
              ]
            )
          }
          publishRealtimeChange({
            type: "access.changed",
            reauthenticate: true,
            userIds: [user.id],
          })
          if (context?.path === "/update-user") await announceName(user.id)
        },
      },
      delete: {
        before: async (user) => {
          await recordBetterAuthAuthorizationChange(user.id, [
            { kind: "subject_relay" },
          ])
        },
        after: async (user) => {
          await recordBetterAuthAuthorizationChange(user.id, [
            { kind: "subject_relay" },
          ])
        },
      },
    },
  },
  rateLimit: {
    modelName: databaseTableName("rateLimit"),
    enabled: true,
    storage: "database",
    window: 60,
    max: 100,
    customRules: {
      "/sign-in/email": { window: 60, max: 5 },
      "/sign-up/email": { window: 60, max: 3 },
      "/email-otp/send-verification-otp": { window: 60, max: 3 },
      "/email-otp/request-password-reset": { window: 60, max: 3 },
      "/email-otp/reset-password": { window: 60, max: 5 },
      "/password-confirmation/confirm": { window: 60, max: 5 },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (context) => {
      // Kiln owns administrative policy and preserves disabled users' login
      // sessions. Better Auth admin endpoints bypass those transactions.
      if (context.path.startsWith("/admin/")) {
        throw new APIError("FORBIDDEN", {
          message: "Use Kiln user management.",
        })
      }
      // Browser accounts go through Kiln's server functions, which never hand
      // another account's session token to page scripts.
      if (context.path.startsWith("/multi-session/") && context.request) {
        throw new APIError("NOT_FOUND")
      }
      // Passkey sign-in options name only the signed-in user's passkeys when
      // a session is present, which would stop adding another account by
      // passkey. Signing in never needs the current session, so leave it out
      // before any check below loads and caches it.
      if (context.path === "/passkey/generate-authenticate-options") {
        // Better Auth merges hook headers into the request's, so blank the
        // cookie rather than deleting it.
        return { context: { headers: new Headers({ cookie: "" }) } }
      }
      // A tab that has not yet followed an account switch must not act as
      // the account the shared cookie now belongs to.
      const renderedAccount = context.request?.headers.get(
        renderedAccountHeader
      )
      if (
        renderedAccount &&
        renderedAccount !== developmentBypassUserId &&
        ((await getSessionFromCtx(context))?.user.id ?? "") !== renderedAccount
      ) {
        throw new APIError("CONFLICT", { message: accountChangedMessage })
      }

      const onboardingPaths = new Set([
        "/get-session",
        "/sign-out",
        "/sign-in/email",
        "/sign-up/email",
        "/verify-email",
        "/send-verification-email",
        "/email-otp/send-verification-otp",
        "/email-otp/verify-email",
        "/email-otp/request-password-reset",
        "/email-otp/reset-password",
        "/request-password-reset",
        "/reset-password",
        // A disabled or unverified account can still switch to another.
        "/multi-session/list-device-sessions",
        "/multi-session/set-active",
        "/multi-session/revoke",
        "/multi-session/remember-active",
        "/development/sign-in",
      ])
      if (!onboardingPaths.has(context.path)) {
        const session = await getSessionFromCtx(context)
        if (
          session &&
          !isAccountVerified({
            emailVerifiedAt:
              (session.user.emailVerifiedAt as Date | null) ?? null,
            manuallyVerifiedAt:
              (session.user.manuallyVerifiedAt as Date | null) ?? null,
            legacyVerificationRecordedAt:
              (session.user.legacyVerificationRecordedAt as Date | null) ??
              null,
          })
        ) {
          throw new APIError("FORBIDDEN", {
            message: "Account verification required.",
          })
        }
      }

      // Every sign-in asks for the second factor; a remembered browser would
      // let a stolen password alone get in.
      if (
        context.path.startsWith("/two-factor/verify-") &&
        context.body?.trustDevice
      ) {
        return { context: { body: { ...context.body, trustDevice: false } } }
      }

      if (context.path !== "/sign-up/email") return

      // Invited identities already exist and claim credentials separately.
      // Mailbox history must not permit creation of a different account.
      if (!publicSignupEnabled()) {
        throw new APIError("FORBIDDEN", {
          message: "New account registration is disabled.",
        })
      }
    }),
  },
  trustedOrigins: parseTrustedOrigins(publicUrl.origin, authUrl.origin),
  advanced: {
    // Better Auth checks its tables when it initializes, which is before
    // Hearth migrates them, and keeps a mismatch until its own migrator
    // clears it. Kiln owns these migrations; see `checkAuthSchema`.
    database: { validateSchema: false },
    cookiePrefix: "kiln",
    useSecureCookies: authUrl.protocol === "https:",
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "lax",
    },
  },
  plugins: [
    admin({ defaultRole: "user", adminRoles: ["admin"] }),
    emailOTP({
      changeEmail: { enabled: true },
      disableSignUp: true,
      expiresIn: 60 * 10,
      otpLength: 6,
      overrideDefaultEmailVerification: true,
      async sendVerificationOTP({ email, otp, type }, context) {
        if (!emailDeliveryConfig()) {
          // Signing up asks for a code by itself, and without email the new
          // account is trusted already.
          const requested = context?.request && new URL(context.request.url)
          if (requested?.pathname.endsWith("/sign-up/email")) return
          throw new APIError("BAD_REQUEST", {
            message:
              "Email delivery is unavailable. Ask an administrator to verify your account.",
          })
        }

        const fingerprint = createHash("sha256")
          .update(`${email.toLowerCase()}:${type}:${otp}`)
          .digest("hex")
          .slice(0, 20)
        // Not waited for: how long it takes would tell whether the address
        // has an account.
        forkAppEffect(
          "auth.code.send",
          sendEmail({
            idempotencyKey: `auth-code/${type}/${fingerprint}`,
            react: AuthCodeEmail({
              code: otp,
              email,
              hearthUrl: publicUrl.toString(),
              purpose: type,
            }),
            subject:
              type === "forget-password"
                ? "Reset your Kiln password"
                : "Your Kiln verification code",
            to: email,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                reportAppError(error, { operation: "auth.code.send" })
              )
            )
          )
        )
      },
    }),
    twoFactor({
      twoFactorTable: databaseTableName("twoFactor"),
      issuer: "Kiln",
      totpOptions: { digits: 6, period: 30 },
      backupCodeOptions: {
        amount: 10,
        length: 10,
        storeBackupCodes: "encrypted",
      },
      twoFactorCookieMaxAge: 60 * 10,
    }),
    passkey({
      rpID: publicUrl.hostname,
      rpName: "Kiln",
      origin: publicUrl.origin,
      schema: {
        passkey: { modelName: databaseTableName("passkey") },
      },
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
    }),
    passwordConfirmation(),
    multiSession({ maximumSessions: maximumBrowserAccounts }),
    browserAccountMemory(),
    developmentSignIn(),
    tanstackStartCookies(),
  ],
})

export type AuthSession = typeof auth.$Infer.Session

export { publicSignupEnabled }

/**
 * Stops Hearth from starting when the migrated tables don't fit Better Auth.
 * Run it after migrating: nothing checks them once Hearth is serving, and
 * sign-in can't work on tables that fail this.
 */
export async function checkAuthSchema(): Promise<void> {
  // This server stores `twoFactor` as `twofactor`, and finds it either way.
  // Better Auth compares names exactly, so it would report the table missing.
  const [[server]] = await databasePool.query<
    Array<RowDataPacket & { foldedTableNames: number | string }>
  >("SELECT @@lower_case_table_names AS foldedTableNames")
  if (Number(server?.foldedTableNames) === 1) return
  const { explicitSchemaCheck } = await auth.$context
  if (!explicitSchemaCheck) {
    throw new Error("Better Auth has no schema check for this database")
  }
  await explicitSchemaCheck()
}

async function recordBetterAuthAuthorizationChange(
  userId: string,
  scopes: ReadonlyArray<
    | { kind: "login_session"; loginSessionId: string }
    | { kind: "subject_relay" }
  >
): Promise<void> {
  await Effect.runPromise(
    Effect.tryPromise({
      try: async () => {
        const { recordAuthorizationChange } =
          await import("@/lib/authorization-delivery")
        await recordAuthorizationChange({ scopes, userId })
      },
      catch: (cause) => cause,
    }).pipe(
      Effect.tapError((cause) =>
        Effect.sync(() => {
          reportAppError(cause, {
            operation: "better-auth-authorization-revision",
          })
        })
      )
    )
  )
}
