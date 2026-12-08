import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, vi } from "vite-plus/test"

import type { RelayEndpoint } from "@/lib/relay-control-endpoint"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { selectRows } from "@/test/seed"

const installation = "kiln-installation-a"

// Relays as Hearth reaches them, each answering with the installation it
// belongs to, and everything each was sent.
const received: Array<{ operation: string; payload: unknown; relay: string }> =
  []
const installations: Record<string, string> = {
  relay0000001: installation,
  relay0000002: "kiln-installation-b",
}

vi.mock("@/lib/relay-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/relay-connection")>()),
  relayRpc: async (
    relay: RelayEndpoint,
    operation: string,
    payload: unknown
  ) => {
    received.push({ operation, payload, relay: relay.id })
    return operation === "relay.installation.read"
      ? { fixed: true, installationId: installations[relay.id] }
      : { conflicts: [], pending: [] }
  },
}))

afterEach(() => {
  received.length = 0
  vi.unstubAllEnvs()
})

describeMysql("Kiln's settings sent to Relays", () => {
  layer(TestDatabase)((it) => {
    it.effect("go only to the Relays of Hearth's own installation", () =>
      Effect.gen(function* () {
        yield* resetDatabase
        vi.stubEnv("KILN_INSTALLATION_ID", installation)
        const { sendKilnSettings } = yield* Effect.promise(
          () => import("@/server/kiln-settings.server")
        )
        const relays = Object.keys(installations).map(
          (id) => ({ id }) as RelayEndpoint
        )
        const sent = yield* Effect.promise(() =>
          sendKilnSettings(relays, {
            force: [],
            settings: { OTEL_EXPORTER_OTLP_HEADERS: "authorization=secret" },
          })
        )

        // The other installation's Relay is asked whose it is, and sent
        // nothing more: the settings hold a credential.
        expect(sent.taken.map((relay) => relay.id)).toEqual(["relay0000001"])
        expect(sent.refused).toEqual([])
        expect(
          received.filter(({ relay }) => relay === "relay0000002")
        ).toEqual([
          {
            operation: "relay.installation.read",
            payload: {},
            relay: "relay0000002",
          },
        ])
        expect(yield* selectRows("relay_setting")).toMatchObject([
          { relay_id: "relay0000001" },
        ])
      })
    )
  })
})
