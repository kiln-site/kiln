import { assert, layer } from "@effect/vitest"
import { Effect } from "effect"

import type { Database } from "@/effect/database"
import { promiseEffect } from "@/effect/promise"
import { inDocument, withDocumentReads } from "@/effect/document-reads"
import { attachRelayOwnersEffect } from "@/effect/relay-owners"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertUser } from "@/test/seed"

const relays = [
  { createdBy: "named", id: "relay-named" },
  { createdBy: "blank", id: "relay-blank" },
  { createdBy: null, id: "relay-unowned" },
]

const seed = Effect.gen(function* () {
  yield* resetDatabase
  yield* insertUser("named", {
    email: "named.owner@example.test",
    name: "Notch",
  })
  yield* insertUser("blank", { email: "private.person@example.test", name: "" })
})

describeMysql("Relay owner identity", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "sharing overlapping owners keeps emails private and sees new owners on the next page",
      () =>
        Effect.gen(function* () {
          yield* seed
          const page = () =>
            new Request("https://hearth.test/backups/runs", {
              headers: { accept: "text/html" },
            })
          const missing = { createdBy: "new-owner", id: "another" }
          const run = Effect.runPromiseWith(yield* Effect.context<Database>())
          const [admin, member] = yield* promiseEffect(() =>
            withDocumentReads(page(), () =>
              Promise.all([
                run(
                  inDocument(
                    attachRelayOwnersEffect([...relays, missing], true)
                  )
                ),
                run(
                  inDocument(
                    attachRelayOwnersEffect([relays[1]!, missing], false)
                  )
                ),
              ])
            )
          )
          assert.strictEqual(
            admin[1]?.ownerEmail,
            "private.person@example.test"
          )
          assert.isNull(member[0]?.ownerEmail)
          assert.notInclude(member[0]?.ownerName ?? "", "private")
          assert.isNull(member[1]?.ownerName)
          yield* insertUser("new-owner", { name: "New owner" })
          const next = yield* promiseEffect(() =>
            withDocumentReads(page(), () =>
              run(inDocument(attachRelayOwnersEffect([missing], false)))
            )
          )
          assert.strictEqual(next[0]?.ownerName, "New owner")
        })
    )
    it.effect("never derives names or emails for non-administrators", () =>
      Effect.gen(function* () {
        yield* seed

        const owners = yield* attachRelayOwnersEffect(relays, false)

        assert.deepStrictEqual(
          owners.map((owner) => owner.ownerEmail),
          [null, null, null]
        )
        assert.strictEqual(owners[0]?.ownerName, "Notch")
        assert.notInclude(owners[1]?.ownerName ?? "", "private")
        assert.isNull(owners[2]?.ownerName)
      })
    )
  })
})
