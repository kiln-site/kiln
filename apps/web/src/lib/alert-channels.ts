import { z } from "zod"

import type { AlertScope } from "@/lib/alerts"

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
  name: string
  scope: AlertScope | null
  type: AlertChannelType
}

export interface AddedAlertChannel {
  id: string
  name: string
  /** What signs a webhook's requests, shown this once. */
  signingSecret: string | null
}
