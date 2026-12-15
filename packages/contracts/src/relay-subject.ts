// How Hearth tells a Relay who asked for a change, for both their audits: a
// person by their user ID, or a CLI credential acting for one as
// `cli/<credential>/<user>`. Hearth builds it and both sides read it here,
// so what one writes the other always classifies the same way.

import { z } from "zod"

const cliSubjectPattern = /^cli\/([^/]+)\/([0-9A-Za-z_-]{1,64})$/u
// A credential's ID is a UUID as Hearth issues it (`randomUUID`), and nothing
// that only looks like one.
const credentialIdSchema = z.uuid()
const cliSessionPrefix = "cli:"

// A file capability keeps the user as its subject for revocation and
// per-user limits. Its signed login session identifies the CLI credential.
export function cliLoginSessionId(credentialId: string): string {
  return `${cliSessionPrefix}${credentialId}`
}

function sessionCredentialId(session: string | undefined): string | null {
  if (!session?.startsWith(cliSessionPrefix)) return null
  const id = session.slice(cliSessionPrefix.length)
  return credentialIdSchema.safeParse(id).success ? id : null
}

/** The subject for a person, or for a CLI credential acting for them. */
export function relaySubject(caller: {
  readonly user: { readonly id: string }
  readonly credentialId?: string | null | undefined
}): string {
  return caller.credentialId
    ? `cli/${caller.credentialId}/${caller.user.id}`
    : caller.user.id
}

/** The credential and user a CLI's subject names; null for anything else. */
export function parseCliRelaySubject(
  subject: string
): { readonly credentialId: string; readonly userId: string } | null {
  const match = cliSubjectPattern.exec(subject)
  return match?.[1] &&
    match[2] &&
    credentialIdSchema.safeParse(match[1]).success
    ? { credentialId: match[1], userId: match[2] }
    : null
}

/**
 * Who asked, as a Relay's audit records it: the person by their user ID, and
 * for a CLI credential the source and which credential. Every audit the Relay
 * writes from a subject spreads this into its details, so Hearth's activity
 * finds the person whichever way the request came.
 */
export function relayAuditSubject(
  subject: string,
  loginSessionId?: string
):
  | { readonly subject: string }
  | {
      readonly cliCredentialId: string
      readonly source: "cli"
      readonly subject: string
    } {
  const cli = parseCliRelaySubject(subject)
  const credentialId = cli?.credentialId ?? sessionCredentialId(loginSessionId)
  return credentialId
    ? {
        cliCredentialId: credentialId,
        source: "cli",
        subject: cli?.userId ?? subject,
      }
    : { subject }
}
