import { resourceTypeSchema } from "@workspace/contracts"
import { z } from "zod"

export const verification = z.enum(["none", "password", "twoFactor"])
export type Verification = z.infer<typeof verification>
export const verificationLabels = {
  none: "No prompt",
  creator: "Creating CLI exempt",
  password: "Password",
  twoFactor: "Two-factor code",
}
export const targetLabels = {
  all: "All instances",
  resource: "Instance",
  tag: "Tag",
  kind: "Instance type",
  relay: "Relay",
  user: "User",
  accounts: "All accounts",
  relays: "All Relays",
}
const targetSchema = z
  .strictObject({
    target: z.enum(
      Object.keys(targetLabels) as Array<keyof typeof targetLabels>
    ),
    subject: z.string().max(128),
  })
  .refine(
    ({ target, subject }) =>
      target === "all" || target === "accounts" || target === "relays"
        ? !subject
        : target === "kind"
          ? resourceTypeSchema.safeParse(subject).success
          : !!subject,
    "Choose a target."
  )
export type PolicyScopeRef = z.infer<typeof targetSchema>
export const policySchema = targetSchema
  .safeExtend({
    id: z.uuid(),
    enabled: z.boolean().default(true),
    revision: z.int().nonnegative(),
    name: z.string().trim().min(1).max(80),
    exclude: z.array(targetSchema).max(64).default([]),
    deletion: verification.or(z.literal("creator")).nullable(),
    move: verification.nullable(),
    access: verification.nullable(),
    finalBackup: z.boolean(),
    preventDelete: z.boolean(),
    cliHours: z.int().min(1).max(8760).nullable(),
  })
  .refine(
    (p) =>
      p.exclude.every(
        (e) =>
          e.target !== "all" &&
          e.target !== "relays" &&
          e.target !== "accounts" &&
          (e.target !== p.target || e.subject !== p.subject) &&
          (p.cliHours === null || e.target === "user")
      ),
    "Choose different exclusions. CLI limits can only exclude accounts."
  )
  .refine(
    (p) =>
      p.cliHours === null || p.target === "user" || p.target === "accounts",
    "CLI limits apply to users."
  )
  .refine(
    (p) =>
      p.deletion ||
      p.move ||
      p.access ||
      p.finalBackup ||
      p.preventDelete ||
      p.cliHours,
    "Choose at least one rule."
  )
export type SecurityPolicy = z.infer<typeof policySchema>
export type PolicyTarget = SecurityPolicy["target"]

export function strongest(
  checks: Array<Verification | null>,
  fallback?: Verification
): Verification
export function strongest(
  checks: Array<Verification | "creator" | null>,
  fallback?: Verification
): Verification | "creator"
export function strongest(
  checks: Array<Verification | "creator" | null>,
  fallback: Verification = "none"
): Verification | "creator" {
  return checks.includes("twoFactor")
    ? "twoFactor"
    : checks.includes("password")
      ? "password"
      : checks.includes("creator")
        ? "creator"
        : checks.includes("none")
          ? "none"
          : fallback
}
export function effectiveRules(policies: SecurityPolicy[]) {
  const hours = policies.flatMap((p) =>
    p.cliHours === null ? [] : [p.cliHours]
  )
  return {
    deletion: strongest(policies.map((p) => p.deletion)),
    move: strongest(policies.map((p) => p.move)),
    access: strongest(policies.map((p) => p.access)),
    finalBackup: policies.some((p) => p.finalBackup),
    preventDelete: policies.some((p) => p.preventDelete),
    cliHours: hours.length ? Math.min(...hours) : null,
  }
}
export const proofHeader = "x-kiln-policy-proof"
export const challengeHeader = "x-kiln-policy-challenge"
export function requiresTwoFactor(policy: SecurityPolicy) {
  return [policy.deletion, policy.move, policy.access].includes("twoFactor")
}

export const policyMutation = z.strictObject({
  policy: policySchema,
  action: z.enum(["save", "enable", "disable", "remove"]),
  proof: z.string().max(128),
})
