import { z } from "zod"

export const cliAccessModes = ["full_access", "read_only"] as const
export const cliAccessModeSchema = z.enum(cliAccessModes)

export const cliAccessTokenPrefix = "kiln_cli_"

/** Whether Hearth could have issued this, so it's worth looking up. */
export function couldBeCliAccessToken(value: string): boolean {
  return value.startsWith(cliAccessTokenPrefix) && value.length <= 256
}

export const cliAccessDurations = [
  "1h",
  "1d",
  "1w",
  "30d",
  "indefinite",
] as const
export const cliAccessDurationSchema = z.enum(cliAccessDurations)

/**
 * The account someone expects to link a CLI as. Hearth's page chooses it
 * first among the accounts signed in on the browser, but they can link
 * another.
 */
export const cliAccountHintSchema = z.email().max(254)

export const cliDeviceCodeRequestSchema = z
  .object({
    accountHint: cliAccountHintSchema.optional(),
    name: z.string().trim().min(1).max(120),
  })
  .strict()

export const cliDeviceCodeResponseSchema = z
  .object({
    deviceCode: z.string().min(32).max(256),
    expiresAt: z.iso.datetime(),
    interval: z.number().int().min(2).max(30),
    userCode: z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u),
    verificationUri: z.url(),
    verificationUriComplete: z.url(),
  })
  .strict()

export const cliDeviceTokenRequestSchema = z
  .object({
    deviceCode: z.string().min(32).max(256),
  })
  .strict()

export const cliDeviceTokenResponseSchema = z
  .object({
    accessToken: z.string().startsWith(cliAccessTokenPrefix),
    // Whom the browser linked the CLI as, which can be another account than
    // the one hinted.
    account: z.object({
      email: z.string().min(1).max(320),
      name: z.string().min(1).max(320),
    }),
    credential: z.object({
      expiresAt: z.iso.datetime().nullable(),
      id: z.uuid(),
      mode: cliAccessModeSchema,
      name: z.string().min(1).max(120),
    }),
    tokenType: z.literal("Bearer"),
  })
  .strict()

export const cliErrorCodes = [
  "access_denied",
  "authentication_required",
  "authorization_pending",
  "conflict",
  "expired_token",
  "forbidden",
  "invalid_grant",
  "invalid_request",
  "not_found",
  "rate_limited",
  "slow_down",
  "unexpected_error",
] as const
export const cliErrorCodeSchema = z.enum(cliErrorCodes)

export const cliErrorResponseSchema = z
  .object({
    error: z.object({
      code: cliErrorCodeSchema,
      message: z.string().min(1),
      retryable: z.boolean(),
    }),
  })
  .strict()

export type CliAccessDuration = z.infer<typeof cliAccessDurationSchema>
export type CliAccessMode = z.infer<typeof cliAccessModeSchema>
export type CliDeviceCodeResponse = z.infer<typeof cliDeviceCodeResponseSchema>
export type CliDeviceTokenResponse = z.infer<
  typeof cliDeviceTokenResponseSchema
>
export type CliErrorCode = z.infer<typeof cliErrorCodeSchema>
