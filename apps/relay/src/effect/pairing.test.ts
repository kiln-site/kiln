import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Exit } from "effect"

import {
  type RelayJoinAnnouncement,
  type RelayJoinResponse,
  relayJoinResponseTranscript,
  relayPairingRequestTranscript,
} from "@workspace/contracts"

import { loadConfig, type RelayConfig } from "../config.js"
import type { RelayPairingError, RelayStateError } from "./errors.js"
import {
  fingerprint,
  loadOrCreateRelayIdentity,
  type RelayIdentity,
} from "./identity.js"
import { relayJoinId, runRelayJoin } from "./join.js"
import { createPairingInvitation, pairHearth } from "./pairing.js"
import { makeRelayStateLayer, RelayStateStore } from "./state.js"
import type { PairingInvitationBundle, PairingRequest } from "./pairing.js"

describe("Relay pairing", () => {
  it.effect(
    "rejects a wrong token, a forged signature and a used invitation",
    () =>
      withRelay(({ config, identity, state }) =>
        Effect.gen(function* () {
          const invitation = yield* createPairingInvitation({
            config,
            identity,
            role: "full_access",
            state,
            tls: null,
          })
          const hearthKeys = ed25519Keys()
          const pair = (request: PairingRequest) =>
            pairHearth({ identity, request, state })

          const wrongToken = yield* pairingFailureCode(
            pair(
              signedPairingRequest(
                { ...invitation, token: randomBytes(32).toString("base64url") },
                hearthKeys
              )
            )
          )
          assert.strictEqual(wrongToken, "invalid_or_expired_invitation")

          const forged = yield* pairingFailureCode(
            pair({
              ...signedPairingRequest(invitation, ed25519Keys()),
              publicKeyPem: hearthKeys.publicKey,
            })
          )
          assert.strictEqual(forged, "invalid_client_signature")
          assert.lengthOf(yield* state.listClients(), 0)

          yield* pair(signedPairingRequest(invitation, hearthKeys))
          const reused = yield* pairingFailureCode(
            pair(signedPairingRequest(invitation, ed25519Keys()))
          )
          assert.strictEqual(reused, "invalid_or_expired_invitation")
        })
      )
  )

  it.effect("lets only the Hearth a join names pair with it", () =>
    withRelay(({ config, identity, state }) =>
      Effect.gen(function* () {
        const hearthKeys = ed25519Keys()
        const invitation = yield* createPairingInvitation({
          config,
          identity,
          join: {
            clientId: fingerprint(hearthKeys.publicKey),
            expiresAt: Date.now() + 60_000,
            invitationId: relayJoinId(joinSecret),
          },
          role: "full_access",
          state,
          tls: null,
        })

        const stranger = yield* pairingFailureCode(
          pairHearth({
            identity,
            request: signedPairingRequest(invitation, ed25519Keys()),
            state,
          })
        )
        assert.strictEqual(stranger, "invalid_or_expired_invitation")
      })
    )
  )

  // Anyone between the Relay and a plain-HTTP Hearth can answer it, and name
  // a client of their own.
  it.effect("trusts no join answer that doesn't prove the join", () =>
    withRelay((relay) =>
      Effect.scoped(
        Effect.gen(function* () {
          const hearthOrigin = yield* forgingHearth
          const answered = yield* Deferred.make<string>()

          const outcome = yield* Effect.raceFirst(
            runRelayJoin(
              { ...relay, link: { hearthOrigin, secret: joinSecret } },
              (event) => {
                if (event.kind === "unreachable")
                  Deferred.doneUnsafe(answered, Exit.succeed(event.reason))
                if (event.kind === "waiting")
                  Deferred.doneUnsafe(answered, Exit.succeed("trusted"))
              }
            ),
            Deferred.await(answered)
          )

          assert.include(outcome, "didn't prove it holds the join")
          assert.isNull(
            yield* relay.state.findInvitationById(relayJoinId(joinSecret))
          )
        })
      )
    )
  )
})

const joinSecret = "abcdefghijklmnopqrs2"

/** Runs `use` with a Relay on a fresh data directory and SQLite state store. */
function withRelay<A, E>(
  use: (relay: {
    readonly config: RelayConfig
    readonly identity: RelayIdentity
    readonly state: RelayStateStore["Service"]
    readonly tls: null
  }) => Effect.Effect<A, E>
) {
  return Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "kiln-relay-pairing-"))),
    (directory) =>
      Effect.gen(function* () {
        const config = loadConfig({
          KILN_RELAY_DATA_DIR: directory,
          KILN_RELAY_HOST: "relay.test",
          KILN_RELAY_TLS_MODE: "managed",
          NODE_ENV: "development",
        })
        const state = yield* RelayStateStore
        const identity = yield* loadOrCreateRelayIdentity(config)
        return yield* use({ config, identity, state, tls: null })
      }).pipe(
        Effect.provide(makeRelayStateLayer(join(directory, "relay.sqlite")))
      ),
    (directory) =>
      Effect.sync(() => rmSync(directory, { force: true, recursive: true }))
  )
}

// Answers a join as Hearth would, but without knowing its code.
const forgingHearth = Effect.acquireRelease(
  Effect.promise(async () => {
    const answer: Omit<RelayJoinResponse, "mac"> = {
      clientId: fingerprint(ed25519Keys().publicKey),
      expiresAt: Date.now() + 60_000,
      status: "pending",
    }
    const server = createServer(async (request, response) => {
      const { joinId, nonce } = JSON.parse(
        await text(request)
      ) as RelayJoinAnnouncement
      response.setHeader("content-type", "application/json")
      response.end(
        JSON.stringify({
          ...answer,
          mac: createHmac("sha256", "not-the-code")
            .update(relayJoinResponseTranscript({ ...answer, joinId, nonce }))
            .digest("base64url"),
        })
      )
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    return server
  }),
  (server) =>
    Effect.sync(() => {
      server.close()
      server.closeAllConnections()
    })
).pipe(
  Effect.map(
    (server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  )
)

function pairingFailureCode<A, R>(
  effect: Effect.Effect<A, RelayPairingError | RelayStateError, R>
) {
  return effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "RelayPairingError" ? error.code : error._tag
    )
  )
}

function ed25519Keys() {
  return generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  })
}

function signedPairingRequest(
  invitation: PairingInvitationBundle,
  keys: { readonly privateKey: string; readonly publicKey: string }
): PairingRequest {
  const unsigned = {
    bootstrapProof: null,
    hearthName: "Hearth Test",
    hearthOrigin: "https://hearth.test",
    invitationId: invitation.envelope.invitationId,
    nonce: randomBytes(24).toString("base64url"),
    publicKeyPem: keys.publicKey,
    signature: "",
    token: invitation.token,
    version: 1 as const,
  }
  return {
    ...unsigned,
    signature: sign(
      null,
      Buffer.from(relayPairingRequestTranscript(unsigned)),
      keys.privateKey
    ).toString("base64url"),
  }
}
