import { Effect, Option, Schema } from "effect"

import {
  AlertChannelError,
  type AlertConnector,
  type AlertMentions,
  type AlertReport,
} from "@/alerts/channels/connector"
import {
  problemOf,
  requestChannel,
  retryAfterMs,
} from "@/alerts/channels/http.server"
import appIcon from "@/assets/alerts/app.png?inline"
import databaseIcon from "@/assets/alerts/database.png?inline"
import relayIcon from "@/assets/alerts/relay.png?inline"
import scheduleIcon from "@/assets/alerts/schedule.png?inline"
import serverIcon from "@/assets/alerts/server.png?inline"
import kilnIcon from "@/assets/branding/app-icon-192.png?inline"
import { discordWebhook, type AlertMention } from "@/lib/alert-channels"
import { alertResource, alertSeverity } from "@/lib/alerts"
import { kilnPublicUrl } from "@/lib/environment"
import { formatElapsed } from "@/lib/format-elapsed"
import {
  notificationHref,
  notificationResourceHref,
} from "@/lib/notification-links"
import {
  alertHeadline,
  alertTitle,
  resourceTypeLabels,
} from "@/lib/notification-text"
import type { AlertContent, NotificationResource } from "@/lib/notifications"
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
const SECTION = 9
const TEXT = 10
const THUMBNAIL = 11
const CONTAINER = 17
const COLLAPSIBLE = 24

const LINK_STYLE = 5
const SUPPRESS_EMBEDS = 1 << 2
const COMPONENTS_V2 = 1 << 15

const colors = {
  critical: 0xe5484d,
  good: 0x30a46c,
  kiln: 0xf76b15,
  over: 0x8b8d98,
  warning: 0xffb224,
}

interface Picture {
  readonly bytes: Uint8Array
  readonly type: string
}

const asset = (dataUrl: string): Picture => ({
  bytes: Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"),
  type: "image/png",
})

const pictures = {
  app: asset(appIcon),
  database: asset(databaseIcon),
  instance: asset(serverIcon),
  kiln: asset(kilnIcon),
  relay: asset(relayIcon),
  schedule: asset(scheduleIcon),
} satisfies Record<NotificationResource["type"] | "kiln" | "schedule", Picture>

interface Link {
  readonly label: string
  readonly url: string
}

interface Card {
  /** When it began, or was over. */
  readonly at: number | null
  readonly color: number
  readonly icon: Picture
  readonly links: ReadonlyArray<Link>
  /** Whom to notify. An edit notifies nobody. */
  readonly mentions: ReadonlyArray<AlertMention>
  /** Everything that was printed, when `text` has no room for it. */
  readonly output: string | null
  readonly place: string | null
  /** What the title doesn't say, in markdown. */
  readonly text: string | null
  readonly title: string
}

const text = (content: string) => ({ content, type: TEXT })

const mentioned = (mentions: ReadonlyArray<AlertMention>) =>
  mentions
    .map(({ id, kind }) => (kind === "role" ? `<@&${id}>` : `<@${id}>`))
    .join(" ")

const idsOf = (
  mentions: ReadonlyArray<AlertMention>,
  kind: AlertMention["kind"]
) => mentions.filter((it) => it.kind === kind).map(({ id }) => id)

// Names and errors come from anywhere, so nothing in them may notify anyone:
// only whom the channel's settings name.
const allowed = (mentions: ReadonlyArray<AlertMention>) => ({
  parse: [],
  roles: idsOf(mentions, "role"),
  users: idsOf(mentions, "user"),
})

// A card is as wide as its longest line. This one is blank, and longer than what
// they say, so they're all as wide. There's room for it beside the icon, and
// zero-width spaces keep Discord from trimming it.
const widthLine = `-# \u200b${"\u00a0".repeat(140)}\u200b`
// What fits in that width.
const MAX_LINE = 52

const linkButtons = (links: ReadonlyArray<Link>) => ({
  components: links.map(({ label, url }) => ({
    label,
    style: LINK_STYLE,
    type: BUTTON,
    url,
  })),
  type: ACTION_ROW,
})

/** A card as Discord's components, its links as buttons or as text. */
function message(card: Card, buttons: boolean) {
  const { at, color, links, mentions, output, place } = card
  const footer = [
    place && plain(place),
    // Which everyone reads in their own language.
    at !== null && `<t:${Math.floor(at / 1_000)}:R>`,
  ].filter(Boolean)
  return {
    allowed_mentions: allowed(mentions),
    attachments: [{ filename: iconName(card), id: 0 }],
    components: [
      ...(mentions.length ? [text(mentioned(mentions))] : []),
      {
        accent_color: color,
        components: [
          {
            accessory: {
              media: { url: `attachment://${iconName(card)}` },
              type: THUMBNAIL,
            },
            components: [
              text(
                [
                  `### ${plain(card.title)}`,
                  card.text,
                  footer.length ? `-# ${footer.join(" · ")}` : null,
                  widthLine,
                ]
                  .filter(Boolean)
                  .join("\n")
              ),
            ],
            type: SECTION,
          },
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
          ...(!links.length
            ? []
            : buttons
              ? [linkButtons(links)]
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
    // The words it was posted with, which its card says too.
    content: null,
    flags: COMPONENTS_V2,
  }
}

// Discord goes by a picture's extension.
const iconName = ({ icon }: Card) => `icon.${icon.type.slice("image/".length)}`

const MAX_OUTPUT = 1_500

const clipped = (value: string, length: number) =>
  value.length > length ? `${value.slice(0, length).trimEnd()}…` : value

/**
 * Output as it was printed. Discord makes a card as wide as this even while it's
 * closed, so its long lines are broken, between words where they can be.
 */
const codeBlock = (output: string) => {
  const lines = clipped(output, MAX_OUTPUT)
    .replaceAll("```", "'''")
    .split("\n")
    .flatMap((line) => line.match(outputLine) ?? [""])
  return `\`\`\`\n${lines.join("\n")}\n\`\`\``
}
const outputLine = new RegExp(
  `.{1,${MAX_LINE}}(?=\\s|$)|.{1,${MAX_LINE}}`,
  "gu"
)

/** Text that shows as it is, whatever markdown is in it. */
const plain = (value: string) =>
  value
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[\\*_~`|<>#[\]()]/gu, "\\$&")
    // Discord pings nobody for these, but would still show "@everyone" as if it
    // had. A backslash doesn't stop it; a zero-width space does.
    .replaceAll("@", "@\u200b")

// What a phone's notification shows as it is, so without backslashes. Lookalikes
// and zero-width spaces keep it from making mentions, links or markdown.
const noticeText = (value: string) =>
  value
    .replace(/\s+/gu, " ")
    .trim()
    .replaceAll("*", "∗")
    .replaceAll("`", "'")
    // Within a word, as in my_app, they do nothing.
    .replace(/(?<![a-z\d])_|_(?![a-z\d])/giu, "ˍ")
    .replace(/[<@\]|~]/gu, "$&\u200b")
    .replace(/^(?=[#>+-]|\d+\.)/u, "\u200b")

/** "Storefront is down · Exited with code 137", for a notification. */
function alertNotice({ alert }: AlertReport) {
  const [line = ""] = (alertTitle(alert).detail ?? "").trim().split("\n")
  return [clipped(alertHeadline(alert, false), 150), clipped(line, 150)]
    .filter(Boolean)
    .join(" · ")
}

/** What went wrong: its first line in brief, and all of it if there's more. */
function reason(detail: string | null) {
  const all = detail?.trim()
  if (!all) return { output: null, text: null }
  const [line = ""] = all.split("\n")
  const brief = clipped(line.trim(), MAX_LINE)
  return { output: brief === all ? null : all, text: plain(brief) }
}

function alertCard({
  alert,
  icon,
  mentions,
  outcome,
  relayName,
}: AlertReport): Card {
  const { detail, title } = alertTitle(alert)
  const { openedAt, resolvedAt } = alert
  const recovered = outcome === "recovered"
  const shared = {
    icon: pictureOf(alert, icon),
    place: placeOf(alert, relayName),
    title: clipped(alertHeadline(alert, recovered), 150),
  }
  if (resolvedAt === null)
    return {
      ...shared,
      at: openedAt,
      color: colors[alertSeverity(alert.kind)],
      links: alertLinks(alert),
      mentions,
      ...reason(detail),
    }
  const lasted = formatElapsed(resolvedAt - openedAt)
  // "Down for 12m · HTTP 502", but "Backup failed 12m earlier".
  const past = !recovered
    ? `No longer applies, after ${lasted}`
    : `${title} ${title.endsWith("failed") ? `${lasted} earlier` : `for ${lasted}`}`
  const why = detail ? `${past} · ${detail}` : past
  return {
    ...shared,
    at: resolvedAt,
    color: recovered ? colors.good : colors.over,
    links: [],
    mentions: [],
    output: null,
    text: plain(why.length > MAX_LINE || why.includes("\n") ? past : why),
  }
}

// The formats Discord shows.
const shownTypes: ReadonlySet<string> = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
])

function pictureOf(alert: AlertContent, icon: AlertReport["icon"]): Picture {
  if (icon && shownTypes.has(icon.contentType))
    return { bytes: icon.image, type: icon.contentType }
  return pictures[
    alertResource(alert)?.type ??
      (alert.kind === "schedule.failed" ? "schedule" : "kiln")
  ]
}

// "App on Frankfurt", "Relay", "Schedule", or nothing for Kiln itself.
function placeOf(alert: AlertContent, relayName: string | null) {
  const resource = alertResource(alert)
  if (!resource) return alert.kind === "schedule.failed" ? "Schedule" : null
  const type = resourceTypeLabels[resource.type]
  return resource.type === "relay" || !relayName
    ? type
    : `${type} on ${relayName}`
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

const kilnCard = (title: string, text: string): Card => ({
  at: null,
  color: colors.kiln,
  icon: pictures.kiln,
  links: [{ label: "Open Alerts", url: linkTo("/monitoring/alerts") }],
  mentions: [],
  output: null,
  place: null,
  text,
  title,
})

// Discord shows names for these without notifying anyone, so someone can see
// that they gave the right IDs.
function testText({ critical, warning }: AlertMentions) {
  return [
    "Nothing is wrong. Alerts reach this channel.",
    critical.length ? `Critical alerts mention ${mentioned(critical)}` : null,
    warning.length ? `Warnings mention ${mentioned(warning)}` : null,
  ]
    .filter(Boolean)
    .join("\n")
}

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

const layOut = Effect.fnUntraced(function* (
  address: Address,
  messageId: string,
  card: Card
) {
  const attempt = Effect.fnUntraced(function* (buttons: boolean) {
    const form = new FormData()
    form.set("payload_json", JSON.stringify(message(card, buttons)))
    const { bytes, type } = card.icon
    form.set(
      "files[0]",
      new Blob([new Uint8Array(bytes)], { type }),
      iconName(card)
    )
    const encoded = new Response(form)
    const body = yield* Effect.promise(() => encoded.arrayBuffer())
    return yield* requestChannel({
      body: new Uint8Array(body),
      headers: { "Content-Type": encoded.headers.get("content-type") ?? "" },
      method: "PATCH",
      url: webhookUrl(
        address,
        `/messages/${messageId}`,
        // Without it, Discord drops components from a webhook a person made.
        { with_components: "true" }
      ),
    })
  })
  // Discord refuses the whole message over a button to a host without a dot,
  // such as http://kiln:3000.
  const buttons = card.links.every(({ url }) =>
    new URL(url).hostname.includes(".")
  )
  const answer = yield* attempt(buttons)
  // Or to one it doesn't like for another reason. An alert matters more than
  // how its links look.
  const last =
    buttons &&
    answer.status === 400 &&
    read(answer).code !== UNKNOWN_CHANNEL &&
    card.links.length
      ? yield* attempt(false)
      : answer
  if (succeeded(last)) return
  // Someone deleted the message, so there's nothing left to correct.
  if (read(last).code === UNKNOWN_MESSAGE) return
  return yield* refusal(last)
})

// Discord's notifications say nothing of what components do, only "Sent an
// image" (https://github.com/discord/discord-api-docs/issues/7854). So a
// message is posted as words, which they do show, and becomes a card at once.
const post = Effect.fnUntraced(function* (
  address: Address,
  notice: string,
  mentions: ReadonlyArray<AlertMention> = []
) {
  const answer = yield* requestChannel({
    body: JSON.stringify({
      allowed_mentions: allowed(mentions),
      avatar_url: "https://kiln.site/icon-192.png",
      content: [noticeText(notice), mentioned(mentions)]
        .filter(Boolean)
        .join("\n"),
      flags: SUPPRESS_EMBEDS,
      username: "Kiln",
    }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
    url: webhookUrl(address, "", { wait: "true" }),
  })
  if (!succeeded(answer)) return yield* refusal(answer)
  return read(answer).id ?? null
})

const postCard = Effect.fnUntraced(function* (address: Address, card: Card) {
  const messageId = yield* post(address, card.title)
  if (messageId) yield* layOut(address, messageId, card)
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
    yield* postCard(
      address,
      kilnCard("Kiln is connected", "Alerts show up here as they happen.")
    )
    return {
      address,
      name: name && !unnamed.has(name) ? name : "Discord",
      refusal: null,
      signingSecret: null,
    }
  }),
  test: (address, mentions) =>
    postCard(address, kilnCard("Test from Kiln", testText(mentions))),
  send: (address, report) =>
    post(address, alertNotice(report), report.mentions),
  revise: (address, messageId, report) =>
    layOut(address, messageId, alertCard(report)),
}
