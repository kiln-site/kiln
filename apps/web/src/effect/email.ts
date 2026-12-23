import { createHash } from "node:crypto"
import type { ReactElement } from "react"

import { Context, Effect, Redacted } from "effect"
import { createTransport } from "nodemailer"
import { render, toPlainText } from "react-email"
import { Resend } from "resend"

import { EmailError } from "@/effect/errors"
import { kilnEmailAttachments } from "@/emails/kiln-email"
import {
  emailDeliveryConfig,
  type EmailDeliveryConfig,
} from "@/lib/environment"

export interface Email {
  /** Names this one email. Resend sends one per key; SMTP can't promise to. */
  idempotencyKey: string
  react: ReactElement
  subject: string
  to: string
}

type RenderedEmail = Omit<Email, "react"> & { html: string; text: string }

/** Hands one email to the service it's sent with. Tests put their own here. */
export const EmailTransport = Context.Reference<
  (
    email: RenderedEmail,
    delivery: EmailDeliveryConfig,
    signal: AbortSignal
  ) => Promise<unknown>
>("kiln/EmailTransport", {
  defaultValue: () => (email, delivery, signal) =>
    delivery.provider === "resend"
      ? sendWithResend(email, delivery, signal)
      : sendWithSmtp(email, delivery, signal),
})

/** Sends one email, with whichever of Resend or an SMTP server is set up. */
export const sendEmail = Effect.fn("Email.send")(function* ({
  react,
  ...email
}: Email) {
  const delivery = emailDeliveryConfig()
  if (!delivery)
    return yield* EmailError.make({ message: "Email isn't set up." })
  const html = yield* Effect.promise(() => render(react))
  const transport = yield* EmailTransport
  yield* Effect.tryPromise({
    try: (signal) =>
      transport({ ...email, html, text: toPlainText(html) }, delivery, signal),
    catch: (cause) => EmailError.make({ message: failureMessage(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        EmailError.make({ message: "The email service didn't answer." }),
    })
  )
})

async function sendWithResend(
  { idempotencyKey, ...email }: RenderedEmail,
  { apiKey, from }: Extract<EmailDeliveryConfig, { provider: "resend" }>,
  signal: AbortSignal
) {
  const { error } = await new Resend(Redacted.value(apiKey)).emails.send(
    { ...email, attachments: kilnEmailAttachments, from },
    { idempotencyKey, signal }
  )
  if (error) throw new Error(error.message)
}

function sendWithSmtp(
  { idempotencyKey, to, ...email }: RenderedEmail,
  delivery: Extract<EmailDeliveryConfig, { provider: "smtp" }>,
  signal: AbortSignal
) {
  const { from, host, password, port, username } = delivery
  const id = createHash("sha256").update(idempotencyKey).digest("hex")
  return createTransport({
    auth: username
      ? { pass: password && Redacted.value(password), user: username }
      : undefined,
    host,
    port,
    // A password only goes to a server that encrypts.
    requireTLS: username !== undefined,
    secure: port === 465,
  }).sendMail({
    ...email,
    attachments: kilnEmailAttachments.map(({ contentId, ...file }) => ({
      ...file,
      cid: contentId,
    })),
    from,
    // Most mail apps show two with the same one once.
    messageId: `<${id}@kiln>`,
    signal,
    to: { address: to, name: "" },
  })
}

// Logged, so any address a mail server quotes is left out.
function failureMessage(cause: unknown) {
  const message = cause instanceof Error ? cause.message : String(cause)
  return message.replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/gu, "[address]")
}
