import { Link, Section, Text } from "react-email"

import { EmailButton, EmailNote, EmailText, KilnEmail } from "./kiln-email"

export interface NotificationEmailItem {
  /** When it happened, in epoch milliseconds. */
  at: number
  detail: string | null
  title: string
}

export interface NotificationEmailProps {
  hearthUrl: string
  /** What happened, oldest first. */
  items: ReadonlyArray<NotificationEmailItem>
  /** The page the button opens. */
  url: string
}

const time = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  timeZone: "UTC",
  timeZoneName: "short",
})

/** Every notification Hearth emails: one on its own, or several as a list. */
export function NotificationEmail({
  hearthUrl,
  items,
  url,
}: NotificationEmailProps) {
  const only = items.length === 1 ? items[0] : undefined
  return (
    <KilnEmail
      hearthUrl={hearthUrl}
      preview={
        only
          ? (only.detail ?? only.title)
          : items.map((item) => item.title).join(" · ")
      }
      title={only?.title ?? `${items.length} new notifications`}
    >
      {only ? (
        <>
          {only.detail ? <EmailText>{only.detail}</EmailText> : null}
          <ItemTime at={only.at} />
        </>
      ) : (
        <Section className="mt-6">
          {items.map((item, index) => (
            <Section
              key={index}
              className="dark:border-border-dark border-0 border-t border-solid border-border py-4"
            >
              <Text className="dark:text-foreground-dark m-0 text-[15px] leading-[22px] font-semibold text-foreground">
                {item.title}
              </Text>
              {item.detail ? (
                <Text className="dark:text-muted-foreground-dark m-0 text-[14px] leading-[22px] text-muted-foreground">
                  {item.detail}
                </Text>
              ) : null}
              <ItemTime at={item.at} />
            </Section>
          ))}
        </Section>
      )}
      <EmailButton href={url}>
        {only ? "Open in Kiln" : "Open notifications"}
      </EmailButton>
      <EmailNote>
        <Link
          href={new URL("/settings/notifications", hearthUrl).toString()}
          className="dark:text-muted-foreground-dark text-muted-foreground underline"
        >
          Choose what Kiln emails you
        </Link>
      </EmailNote>
    </KilnEmail>
  )
}

function ItemTime({ at }: { at: number }) {
  return (
    <Text className="dark:text-muted-foreground-dark mt-2 mb-0 font-mono text-[11px] leading-[16px] text-muted-foreground">
      {time.format(at)}
    </Text>
  )
}

NotificationEmail.PreviewProps = {
  hearthUrl: "https://hearth.kiln.site/",
  items: [
    {
      at: Date.UTC(2026, 0, 12, 14, 3),
      detail: "Frankfurt - Hearth lost its connection",
      title: "Your Relay is offline",
    },
    {
      at: Date.UTC(2026, 0, 12, 14, 4),
      detail: "Shop - Its health check fails: HTTP 502",
      title: "Your App is unhealthy",
    },
  ],
  url: "https://hearth.kiln.site/notifications",
} satisfies NotificationEmailProps

export default NotificationEmail
