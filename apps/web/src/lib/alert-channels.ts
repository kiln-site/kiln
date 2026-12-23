import { z } from "zod"

import type { AlertScope, AlertSeverity } from "@/lib/alerts"

// Alert channels: where alerts are sent for everyone who's there, such as a
// Discord channel, rather than to one person (docs/alerts.md). As pages read
// and write them; a channel's address is a secret, written and never read
// back.

export const alertChannelTypes = ["discord", "webhook"] as const
export type AlertChannelType = (typeof alertChannelTypes)[number]

export const alertChannelLabels = {
  discord: "Discord",
  webhook: "Webhook",
} satisfies Record<AlertChannelType, string>

/**
 * What can be wrong with a channel, as briefly as its row has room for. The
 * failure's own message says the rest.
 */
export const alertChannelProblems = {
  deleted: "Webhook deleted",
  "rate-limited": "Rate limited",
  refused: "Message refused",
  "server-error": "Server error",
  silent: "No answer",
  "thread-deleted": "Thread deleted",
  unreachable: "Unreachable",
  unreadable: "Address unreadable",
} as const
export type AlertChannelProblem = keyof typeof alertChannelProblems

const discordHosts: ReadonlySet<string> = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
])

/** The webhook a Discord webhook's URL names, or null for any other. */
export function discordWebhook(
  url: URL
): { id: string; threadId?: string; token: string } | null {
  if (!discordHosts.has(url.hostname)) return null
  const [, id, token] =
    /^\/api(?:\/v\d+)?\/webhooks\/(\d{5,25})\/([\w-]{20,200})\/?$/u.exec(
      url.pathname
    ) ?? []
  if (!id || !token) return null
  const threadId = url.searchParams.get("thread_id")
  return {
    id,
    token,
    ...(threadId && /^\d{5,25}$/u.test(threadId) && { threadId }),
  }
}

/** What a pasted address is, or why it can't be a channel. */
export function readChannelUrl(
  input: string
): { type: AlertChannelType; url: URL } | { problem: string } {
  const text = input.trim()
  if (!URL.canParse(text)) return { problem: "Paste a whole address" }
  const url = new URL(text)
  // Never sent, so it makes no other address.
  url.hash = ""
  if (url.protocol !== "https:")
    return { problem: "The address has to start with https://" }
  if (url.username || url.password)
    return { problem: "The address can't have a username or password in it" }
  if (discordHosts.has(url.hostname))
    return discordWebhook(url)
      ? { type: "discord", url }
      : { problem: "That isn't a Discord webhook's URL" }
  return { type: "webhook", url }
}

// Discord's IDs are numbers of 64 bits, and it refuses a whole message over one
// that can't be an ID.
const discordId = /^\d{17,20}$/u
const isDiscordId = (id: string) => discordId.test(id) && BigInt(id) < 2n ** 64n

const mentionId = z.string().refine(isDiscordId, "That isn't a Discord ID")

/** A role or person channels can mention, saved once for all of them. */
export const alertMentionSchema = z.strictObject({
  id: mentionId,
  kind: z.enum(["role", "user"]),
  /** What Kiln calls it, which Discord doesn't tell. */
  name: z.string().trim().max(50),
})
export type AlertMention = z.infer<typeof alertMentionSchema>

export const deleteAlertMentionSchema = z.strictObject({ id: mentionId })

export const maxAlertMentions = 10

const mentionIds = z.array(mentionId).max(maxAlertMentions)
const alertMentionIdsSchema = z.strictObject({
  critical: mentionIds,
  warning: mentionIds,
} satisfies Record<AlertSeverity, typeof mentionIds>)
/** Whom a channel mentions for each severity, by ID. */
export type AlertMentionIds = z.infer<typeof alertMentionIdsSchema>

/**
 * The ID in what someone pasted, as Discord copies it or as a message holds
 * it, `<@&123>` for a role and `<@123>` for a person. A bare one doesn't say
 * which it is.
 */
export function readDiscordMention(
  input: string
): { id: string; kind: AlertMention["kind"] | null } | null {
  const [, mark, wrapped, bare] =
    /^(?:<@([&!]?)(\d+)>|(\d+))$/u.exec(input.trim()) ?? []
  const id = wrapped ?? bare
  if (!id || !isDiscordId(id)) return null
  return { id, kind: bare ? null : mark === "&" ? "role" : "user" }
}

const name = z.string().trim().max(100)
/** Which alerts it gets: of one scope, or null for them all. */
const scope = z.enum(["instance", "kiln"]).nullable()

export const addAlertChannelSchema = z.strictObject({
  /** Blank for what the service calls it. */
  name,
  scope,
  url: z
    .string()
    .trim()
    .max(2_000)
    .superRefine((value, context) => {
      const read = readChannelUrl(value)
      if ("problem" in read)
        context.addIssue({ code: "custom", message: read.problem })
    }),
})
export type AddAlertChannel = z.infer<typeof addAlertChannelSchema>

export const changeAlertChannelSchema = z.strictObject({
  id: z.uuid(),
  mentions: alertMentionIdsSchema,
  name: name.min(1, "Enter a name"),
  scope,
})
export type ChangeAlertChannel = z.infer<typeof changeAlertChannelSchema>

/** A channel, as those who run Kiln see it. */
export interface AlertChannelView {
  id: string
  /** The newest problem sending there, until something arrives again. */
  failure: { at: number; message: string; problem: AlertChannelProblem } | null
  lastSentAt: number | null
  /** Whom each severity's alerts mention, where a service can. */
  mentions: AlertMentionIds
  name: string
  scope: AlertScope | null
  type: AlertChannelType
}

export interface AlertChannelList {
  channels: Array<AlertChannelView>
  /** Every saved role and person, by name. */
  mentions: Array<AlertMention>
}

export interface AddedAlertChannel {
  /** Whether it took the first message, or needs its signing secret first. */
  accepted: boolean
  id: string
  name: string
  /** What signs a webhook's requests, shown this once. */
  signingSecret: string | null
}
