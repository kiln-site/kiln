import { createServer } from "node:net"
import { createElement } from "react"

import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import { sendEmail } from "@/effect/email"

afterEach(() => {
  vi.unstubAllEnvs()
})

// A mail server that takes anything and offers no encryption, keeping every
// line it's sent.
const plainServer = Effect.acquireRelease(
  Effect.callback<{ close: () => void; lines: Array<string>; port: number }>(
    (resume) => {
      const lines: Array<string> = []
      const server = createServer((socket) => {
        let data = false
        socket.on("error", () => undefined)
        socket.write("220 mail.example.com ESMTP\r\n")
        socket.on("data", (chunk) => {
          for (const line of chunk.toString("utf8").split("\r\n")) {
            if (!line) continue
            lines.push(line)
            if (data && line !== ".") continue
            data = line === "DATA"
            socket.write(data ? "354 Go ahead\r\n" : "250 AUTH PLAIN\r\n")
          }
        })
      })
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        resume(
          Effect.succeed({
            close: () => server.close(),
            lines,
            port: typeof address === "object" && address ? address.port : 0,
          })
        )
      })
    }
  ),
  ({ close }) => Effect.sync(close)
)

const send = (port: number, subject: string) => {
  vi.stubEnv("RESEND_API_KEY", "")
  vi.stubEnv("SMTP_HOST", "127.0.0.1")
  vi.stubEnv("SMTP_PORT", String(port))
  vi.stubEnv("SMTP_FROM_EMAIL", "Kiln <kiln@example.com>")
  return sendEmail({
    idempotencyKey: "test/1",
    react: createElement("p", null, "It works"),
    subject,
    to: "person@example.com",
  })
}

it.live("never sends the password to a server that doesn't encrypt", () =>
  Effect.gen(function* () {
    const { lines, port } = yield* plainServer
    vi.stubEnv("SMTP_USERNAME", "kiln")
    vi.stubEnv("SMTP_PASSWORD", "mail-password")
    yield* Effect.flip(send(port, "Hello"))
    assert.isFalse(lines.some((line) => /^(AUTH|MAIL|DATA)/iu.test(line)))
  }).pipe(Effect.scoped)
)

it.live("keeps a name with line breaks from adding headers", () =>
  Effect.gen(function* () {
    const { lines, port } = yield* plainServer
    yield* send(port, "Join Shop\r\nBcc: other@example.com")
    assert.include(lines, "It works")
    assert.isFalse(lines.some((line) => /^Bcc:/iu.test(line)))
  }).pipe(Effect.scoped)
)
