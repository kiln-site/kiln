import { layer } from "@effect/vitest"
import { Effect } from "effect"
import { expect } from "vite-plus/test"

import { kilnGitRepository } from "@/lib/environment"
import { channelReleases } from "@/lib/release-version"
import { TestDatabase, describeMysql, resetDatabase } from "@/test/database"
import { insertRows } from "@/test/seed"
import { scheduledKilnReleasesEffect } from "./kiln-release-feed"

const release = (
  version: string,
  channel: "nightly" | "stable",
  publishedAt: number
) => ({
  aliases: "[]",
  channel,
  manifest_url: `https://example.test/${version}/release-manifest.json`,
  name: version,
  published_at: publishedAt,
  tag: `v${version}`,
  url: `https://example.test/${version}`,
  version,
})

// A nightly a day, from the first of January 2026.
const nightOf = (night: number) =>
  new Date(Date.UTC(2026, 0, 1 + night))
    .toISOString()
    .slice(0, 10)
    .replaceAll("-", "")

describeMysql("Kiln's release feed for scheduled updates", () => {
  layer(TestDatabase)((it) => {
    it.effect(
      "keeps Kiln on :latest on the stable release after a long run of nightlies",
      () =>
        Effect.gen(function* () {
          yield* resetDatabase
          // Checked just now, so Hearth reads its own copy.
          yield* insertRows("setting", {
            created_at: 0,
            id: "00000000-0000-4000-8000-000000000003",
            setting_key: "kiln.releaseFeed",
            setting_value: JSON.stringify({
              checkedAt: 0,
              historyPage: null,
              repository: kilnGitRepository(),
            }),
            updated_at: 0,
            user_id: null,
          })
          yield* insertRows("system_release", [
            release("0.1.0", "stable", 1_000),
            ...Array.from({ length: 150 }, (_, night) =>
              release(
                `0.2.0-nightly.${nightOf(night)}.120000`,
                "nightly",
                2_000 + night
              )
            ),
          ])
          const { releases } = yield* scheduledKilnReleasesEffect()
          expect(
            channelReleases("latest", releases).map(({ version }) => version)
          ).toEqual(["0.1.0"])
          expect(channelReleases("latest-nightly", releases)[0]?.version).toBe(
            `0.2.0-nightly.${nightOf(149)}.120000`
          )
        })
    )
  })
})
