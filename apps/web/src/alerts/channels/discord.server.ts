import { Effect, Option, Schema } from "effect"

import {
  AlertChannelError,
  type AlertConnector,
  type AlertReport,
} from "@/alerts/channels/connector"
import {
  problemOf,
  requestChannel,
  retryAfterMs,
} from "@/alerts/channels/http.server"
import { discordWebhook } from "@/lib/alert-channels"
import { alertResource } from "@/lib/alerts"
import { kilnPublicUrl } from "@/lib/environment"
import { formatElapsed } from "@/lib/format-elapsed"
import {
  notificationHref,
  notificationResourceHref,
} from "@/lib/notification-links"
import { alertTitle, resourceTypeLabels } from "@/lib/notification-text"
import type { AlertContent, AlertKind } from "@/lib/notifications"
import type { PublicHttpsAnswer } from "@/lib/public-https.server"

// Alerts in a Discord channel, through a webhook someone made there. An alert
// is one message, laid out with Discord's components, and edited as it
// changes and once it's over.
// https://docs.discord.com/developers/components/reference

const Address = Schema.Struct({
  id: Schema.String,
  /** The thread it posts in, when its URL named one. */
  threadId: Schema.optional(Schema.String),
  token: Schema.String,
})
type Address = typeof Address.Type

// Component types.
const ACTION_ROW = 1
const BUTTON = 2
const TEXT = 10
const SEPARATOR = 14
const CONTAINER = 17
const COLLAPSIBLE = 24

const LINK_STYLE = 5
const COMPONENTS_V2 = 1 << 15

const colors = {
  bad: 0xe5484d,
  good: 0x30a46c,
  kiln: 0xf76b15,
  over: 0x8b8d98,
  warning: 0xffb224,
}

interface Link {
  readonly label: string
  readonly url: string
}

interface Card {
  readonly color: number
  /** What it's all about, in markdown. */
  readonly heading: string
  readonly text: string | null
  /** Too long to always show, as it was printed. */
  readonly output: string | null
  readonly footer: string | null
  readonly links: ReadonlyArray<Link>
}

const text = (content: string) => ({ content, type: TEXT })

/** A card as Discord's components, its links as buttons or as text. */
function message(
  { color, footer, heading, links, output, text: body }: Card,
  buttons: boolean
) {
  return {
    // Names and errors come from anywhere: none of them may ping anyone.
    allowed_mentions: { parse: [] },
    components: [
      {
        accent_color: color,
        components: [
          text(`### ${heading}${body ? `\n${body}` : ""}`),
          ...(output
            ? [
                {
                  items: [
                    {
                      components: [text(codeBlock(output))],
                      label: "What went wrong",
                    },
                  ],
                  type: COLLAPSIBLE,
                },
              ]
            : []),
          // A collapsible draws a line below itself.
          ...(footer && !output ? [{ type: SEPARATOR }] : []),
          ...(footer ? [text(`-# ${footer}`)] : []),
          ...(!links.length
            ? []
            : buttons
              ? [
                  {
                    components: links.map(({ label, url }) => ({
                      label,
                      style: LINK_STYLE,
                      type: BUTTON,
                      url,
                    })),
                    type: ACTION_ROW,
                  },
                ]
              : [
                  text(
                    links
                      .map(({ label, url }) => `[${label}](${url})`)
                      .join(" · ")
                  ),
                ]),
        ],
        type: CONTAINER,
      },
    ],
    flags: COMPONENTS_V2,
  }
}

const MAX_OUTPUT = 1_500
// What's still easy to read without opening anything.
const SHORT_DETAIL = 200

const codeBlock = (output: string) =>
  `\`\`\`\n${(output.length > MAX_OUTPUT ? `${output.slice(0, MAX_OUTPUT)}…` : output).replaceAll("```", "'''")}\n\`\`\``

/** Text that shows as it is, whatever markdown is in it. */
const plain = (value: string) =>
  value
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\\*_~`|<>#[\]()]/gu, "\\$&")
    // Discord pings nobody for these, but would still show "@everyone" as if it
    // had. A backslash doesn't stop it; a zero-width space does.
    .replaceAll("@", "@\u200b")

const clipped = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length)}…` : value

/** A time everyone reads in their own time zone. */
const at = (timestamp: number, style: "R" | "f" | "t") =>
  `<t:${Math.floor(timestamp / 1_000)}:${style}>`

// What stops something from working now. The rest needs someone too, but
// what runs goes on running.
const urgent: ReadonlySet<AlertKind> = new Set([
  "instance.unhealthy",
  "instance.unreachable",
  "relay.offline",
])

function alertCard({ alert, outcome, relayName }: AlertReport): Card {
  const { detail, subject, title } = alertTitle(alert)
  const name = plain(clipped(subject, 100))
  const long =
    detail !== null && (detail.length > SHORT_DETAIL || detail.includes("\n"))
  const place = placeOf(alert, relayName)
  const { openedAt, resolvedAt } = alert
  if (resolvedAt === null) {
    const bad = urgent.has(alert.kind)
    return {
      color: bad ? colors.bad : colors.warning,
      footer: `${place} · Started ${at(openedAt, "R")}`,
      heading: `${bad ? "🔴" : "🟠"} ${name}`,
      links: alertLinks(alert),
      output: long ? detail : null,
      text: `**${plain(title)}**${detail && !long ? `\n${plain(detail)}` : ""}`,
    }
  }
  const lasted = formatElapsed(resolvedAt - openedAt)
  const recovered = outcome === "recovered"
  return {
    color: recovered ? colors.good : colors.over,
    footer: `${place} · ${at(openedAt, "f")} to ${at(resolvedAt, "t")}`,
    heading: `${recovered ? "🟢" : "⚪"} ${name}`,
    links: alertLinks(alert),
    output: null,
    text: `**${recovered ? "Recovered" : "No longer applies"}** after ${lasted}\nWas: ${plain(title)}${detail && !long ? ` · ${plain(detail)}` : ""}`,
  }
}

// "App on Frankfurt", "Relay", "Schedule".
function placeOf(alert: AlertContent, relayName: string | null) {
  const resource = alertResource(alert)
  if (!resource) return alert.kind === "schedule.failed" ? "Schedule" : "Kiln"
  const type = resourceTypeLabels[resource.type]
  return resource.type === "relay" || !relayName
    ? type
    : `${type} on ${plain(relayName)}`
}

const linkTo = (href: string) => new URL(href, kilnPublicUrl()).toString()

function alertLinks(alert: AlertContent): ReadonlyArray<Link> {
  const href = notificationHref(alert, true)
  const resource = alertResource(alert)
  return [
    { label: "Open in Kiln", url: linkTo(href ?? "/monitoring/alerts") },
    ...(alert.kind === "instance.unhealthy" && resource
      ? [
          {
            label: "Logs",
            url: linkTo(`${notificationResourceHref(resource)}/logs`),
          },
        ]
      : []),
    ...(alert.kind === "instance.unreachable" && /^https?:/u.test(alert.url)
      ? [{ label: "Visit", url: alert.url }]
      : []),
    // Discord refuses a longer one.
  ].filter(({ url }) => url.length <= 512)
}

const alertsLink = () => ({
  label: "Open Alerts",
  url: linkTo("/monitoring/alerts"),
})

const Answer = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.optional(Schema.Number),
    id: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    retry_after: Schema.optional(Schema.Number),
  })
)
const decodeAnswer = Schema.decodeUnknownOption(Answer)

const UNKNOWN_CHANNEL = 10_003
const UNKNOWN_MESSAGE = 10_008

const webhookUrl = (
  { id, threadId, token }: Address,
  path: string,
  query: Record<string, string>
) => {
  const url = new URL(
    `https://discord.com/api/v10/webhooks/${id}/${token}${path}`
  )
  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value)
  if (threadId) url.searchParams.set("thread_id", threadId)
  return url
}

const read = (answer: PublicHttpsAnswer) =>
  Option.getOrElse(decodeAnswer(answer.body), (): typeof Answer.Type => ({}))

/** Why Discord refused something, for those who run Kiln. */
function refusal(answer: PublicHttpsAnswer) {
  const { code, message: reason, retry_after: seconds } = read(answer)
  // Only a thread can go and leave its webhook behind.
  if (code === UNKNOWN_CHANNEL)
    return AlertChannelError.make({
      message:
        "Discord no longer has the thread this posts in. Delete the channel and add it again with another.",
      permanent: true,
      problem: "thread-deleted",
    })
  if (answer.status === 429)
    return AlertChannelError.make({
      message: "Discord is limiting how often Kiln posts. Alerts may be late.",
      permanent: false,
      problem: "rate-limited",
      retryAfterMs: seconds ? seconds * 1_000 : retryAfterMs(answer),
    })
  if (answer.status === 401 || answer.status === 404)
    return AlertChannelError.make({
      message:
        "Discord no longer has this webhook. Make a new one there, then add it as a new channel.",
      permanent: true,
      problem: "deleted",
    })
  return AlertChannelError.make({
    message: reason
      ? `Discord refused the message: ${reason}`
      : `Discord answered HTTP ${answer.status}.`,
    permanent: answer.status >= 400 && answer.status < 500,
    problem: problemOf(answer),
  })
}

const succeeded = ({ status }: PublicHttpsAnswer) =>
  status >= 200 && status < 300

const submit = Effect.fnUntraced(function* (
  address: Address,
  card: Card,
  messageId?: string
) {
  const attempt = (buttons: boolean) =>
    requestChannel({
      body: JSON.stringify({
        ...message(card, buttons),
        // Only a new message can say who it's from.
        ...(messageId === undefined && {
          avatar_url: "https://kiln.site/icon-192.png",
          username: "Kiln",
        }),
      }),
      method: messageId === undefined ? "POST" : "PATCH",
      url: webhookUrl(
        address,
        messageId === undefined ? "" : `/messages/${messageId}`,
        // Without it, Discord drops components from a webhook a person made.
        {
          with_components: "true",
          ...(messageId === undefined && { wait: "true" }),
        }
      ),
    })
  const answer = yield* attempt(true)
  // Discord refuses the whole message over a button to a host without a dot,
  // such as http://kiln:3000. An alert matters more than how its links look.
  return answer.status === 400 &&
    read(answer).code !== UNKNOWN_CHANNEL &&
    card.links.length
    ? yield* attempt(false)
    : answer
})

const post = Effect.fnUntraced(function* (address: Address, card: Card) {
  const answer = yield* submit(address, card)
  if (!succeeded(answer)) return yield* refusal(answer)
  return read(answer).id ?? null
})

// What Discord calls a webhook nobody named, which says nothing of it here.
const unnamed: ReadonlySet<string> = new Set(["Captain Hook", "Spidey Bot"])

export const discordConnector: AlertConnector<Address> = {
  type: "discord",
  address: Address,
  identity: (url) => {
    const webhook = discordWebhook(url)
    return `${webhook?.id}:${webhook?.threadId ?? ""}`
  },
  connect: Effect.fnUntraced(function* (url) {
    const address = discordWebhook(url)
    if (!address)
      return yield* AlertChannelError.make({
        message: "That isn't a Discord webhook's URL",
        permanent: true,
        problem: "refused",
      })
    const answer = yield* requestChannel({
      method: "GET",
      url: webhookUrl(address, "", {}),
    })
    if (!succeeded(answer))
      return yield* answer.status === 401 || answer.status === 404
        ? AlertChannelError.make({
            message: "Discord doesn't know this webhook. Copy its URL again.",
            permanent: true,
            problem: "deleted",
          })
        : refusal(answer)
    const name = read(answer).name?.trim()
    yield* post(address, {
      color: colors.kiln,
      footer: null,
      heading: "Kiln is connected",
      links: [alertsLink()],
      output: null,
      text: "Alerts are posted here when something breaks, and updated once it’s over.",
    })
    return {
      address,
      name: name && !unnamed.has(name) ? name : "Discord",
      signingSecret: null,
    }
  }),
  test: (address) =>
    post(address, {
      color: colors.kiln,
      footer: null,
      heading: "Test from Kiln",
      links: [alertsLink()],
      output: null,
      text: "Nothing is wrong. Alerts reach this channel.",
    }),
  send: (address, report) => post(address, alertCard(report)),
  revise: Effect.fnUntraced(function* (address, messageId, report) {
    const answer = yield* submit(address, alertCard(report), messageId)
    if (succeeded(answer)) return
    // Someone deleted the message, so there's nothing left to correct.
    if (read(answer).code === UNKNOWN_MESSAGE) return
    return yield* refusal(answer)
  }),
}
