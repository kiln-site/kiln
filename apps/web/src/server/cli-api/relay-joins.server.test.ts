import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto"

import { assert, layer } from "@effect/vitest"
import {
  newInstanceId,
  relayJoinAnnouncementTranscript,
  type RelayJoinEnvelope,
} from "@workspace/contracts"
import { Effect } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { afterAll, vi } from "vite-plus/test"

import { disposeAppRuntime } from "@/effect/runtime"
import { databaseTableName } from "@/lib/database-config"
import {
  answerRelayJoinAnnouncement,
  openRelayJoinEffect,
  relayJoinViewEffect,
} from "@/server/relay-join.server"
import { askCliApi, insertCliCredential } from "@/test/cli-api"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

// Confirming a Relay from the CLI is the second approval its install asks
// for: only the person who opened the join, through a credential that may
// change things, for the Relay whose fingerprint its installer printed.

// Before the imports above load Better Auth, which reads it.
vi.hoisted(() => vi.stubEnv("BETTER_AUTH_SECRETS", `1:${"x".repeat(32)}`))
afterAll(() => disposeAppRuntime())

// A Relay's announcement for a join, as effect/join.ts on the Relay sends
// it, keyed by the join's secret.
const announceRelay = (joinId: string, secret: string) => {
  const { publicKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  })
  const envelope: RelayJoinEnvelope = {
    browserOrigin: "https://relay.test:4100",
    caCertificatePem: null,
    controlEndpoint: "wss://relay.test:4100/v1/socket",
    installation: { fixed: false, id: null, replace: true },
    invitationId: joinId,
    relayBuild: "1.0.0",
    relayFingerprint: createHash("sha256")
      .update(
        createPublicKey(publicKey).export({ format: "der", type: "spki" })
      )
      .digest("base64url"),
    relayId: newInstanceId(),
    relayName: "Relay",
    relayPublicKeyPem: publicKey,
  }
  const unsigned = {
    envelope,
    joinId,
    nonce: randomBytes(32).toString("base64url"),
    version: 1 as const,
  }
  return answerRelayJoinAnnouncement(
    new Request("https://hearth.test/api/relays/join", {
      body: JSON.stringify({
        ...unsigned,
        mac: createHmac("sha256", secret)
          .update(relayJoinAnnouncementTranscript(unsigned))
          .digest("base64url"),
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    "203.0.113.7"
  ).pipe(Effect.as(envelope.relayFingerprint))
}

const verified = { emailVerifiedAt: new Date(Date.UTC(2026, 0, 1)) }

// The owner's join, which a Relay answered, and the credentials asking.
// Made on Hearth's own clock, which the CLI API's requests read.
const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("owner", { ...verified, role: "relay_creator" })
  yield* insertUser("stranger", { ...verified, role: "relay_creator" })
  yield* insertUser("member", verified)
  const join = yield* openRelayJoinEffect("owner")
  const fingerprint = yield* announceRelay(join.id, join.secret ?? "")
  return {
    fingerprint,
    joinId: join.id,
    owner: (yield* insertCliCredential("owner")).token,
    ownerReadOnly: (yield* insertCliCredential("owner", { mode: "read_only" }))
      .token,
    stranger: (yield* insertCliCredential("stranger")).token,
    member: (yield* insertCliCredential("member")).token,
  }
}).pipe(TestClock.withLive)

const confirm = (joinId: string, token: string, fingerprint: string) =>
  askCliApi(`/relays/joins/${joinId}/confirm`, {
    body: { fingerprint },
    method: "POST",
    token,
  })

const stateOf = (joinId: string) =>
  relayJoinViewEffect("owner", joinId).pipe(
    Effect.map((join) => join.state),
    TestClock.withLive
  )

describeMysql("confirming a Relay from the CLI", () => {
  layer(TestDatabase)((it) => {
    it.effect("shows the owner the Relay that answered, and nobody else", () =>
      Effect.gen(function* () {
        const { fingerprint, joinId, member, owner, stranger } = yield* seed
        const shown = yield* askCliApi(`/relays/joins/${joinId}`, {
          token: owner,
        })
        assert.strictEqual(shown.status, 200, shown.text)
        assert.strictEqual(shown.body?.state, "announced")
        assert.strictEqual(
          (shown.body?.relay as { fingerprint?: string } | null)?.fingerprint,
          fingerprint
        )

        const hidden = yield* askCliApi(`/relays/joins/${joinId}`, {
          token: stranger,
        })
        assert.strictEqual(hidden.status, 404, hidden.text)
        const refused = yield* askCliApi(`/relays/joins/${joinId}`, {
          token: member,
        })
        assert.strictEqual(refused.status, 403, refused.text)
      })
    )

    it.effect(
      "refuses anyone but the owner through a credential that may change things",
      () =>
        Effect.gen(function* () {
          const { fingerprint, joinId, member, ownerReadOnly, stranger } =
            yield* seed
          const readOnly = yield* confirm(joinId, ownerReadOnly, fingerprint)
          assert.strictEqual(readOnly.status, 403, readOnly.text)
          assert.strictEqual(readOnly.body?._tag, "CliForbidden")
          const theirs = yield* confirm(joinId, stranger, fingerprint)
          assert.strictEqual(theirs.status, 404, theirs.text)
          const notAdder = yield* confirm(joinId, member, fingerprint)
          assert.strictEqual(notAdder.status, 403, notAdder.text)
          assert.strictEqual(yield* stateOf(joinId), "announced")
        })
    )

    it.effect(
      "refuses a fingerprint other than the answering Relay's, or a join that expired",
      () =>
        Effect.gen(function* () {
          const { joinId, owner, fingerprint } = yield* seed
          const other = createHash("sha256")
            .update("another relay")
            .digest("base64url")
          const wrong = yield* confirm(joinId, owner, other)
          assert.strictEqual(wrong.status, 409, wrong.text)
          assert.strictEqual(yield* stateOf(joinId), "announced")

          const sql = yield* SqlClient.SqlClient
          yield* sql`
            UPDATE ${sql(databaseTableName("relay_join"))}
               SET expires_at = ${Date.now() - 1}
             WHERE id = ${joinId}
          `
          const expired = yield* confirm(joinId, owner, fingerprint)
          assert.strictEqual(expired.status, 409, expired.text)
          assert.strictEqual(yield* stateOf(joinId), "expired")

          const unknown = yield* confirm("a".repeat(22), owner, fingerprint)
          assert.strictEqual(unknown.status, 404, unknown.text)
        })
    )

    it.effect("adds the Relay whose fingerprint its installer printed", () =>
      Effect.gen(function* () {
        const { fingerprint, joinId, owner } = yield* seed
        const confirmed = yield* confirm(joinId, owner, fingerprint)
        assert.strictEqual(confirmed.status, 200, confirmed.text)
        assert.strictEqual(confirmed.body?.state, "confirming")
        assert.strictEqual(yield* stateOf(joinId), "confirming")
      })
    )
  })
})
