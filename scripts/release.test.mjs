import assert from "node:assert/strict"
import { test } from "vite-plus/test"

import {
  nightlyRollingTags,
  validateReleaseManifest,
  validateStablePromotion,
} from "./release.mjs"
import { kilnImageRepository } from "../packages/contracts/src/git-repository.ts"

const repository = "https://github.com/example/fork"

test("fork manifests cannot select upstream or another fork's images", () => {
  const manifest = {
    schemaVersion: 1,
    channel: "stable",
    version: "1.2.0",
    commit: "a".repeat(40),
    compatibility: { relayProtocol: 3 },
    components: {
      hearth: {
        image: kilnImageRepository("hearth", repository),
        digest: `sha256:${"b".repeat(64)}`,
      },
      relay: {
        image: kilnImageRepository("relay", repository),
        digest: `sha256:${"c".repeat(64)}`,
      },
    },
  }
  validateReleaseManifest(manifest, repository, "1.2.0")
  assert.throws(
    () =>
      validateReleaseManifest(
        manifest,
        "https://github.com/another/fork",
        "1.2.0"
      ),
    /Unexpected/u
  )
  manifest.components.hearth.image = kilnImageRepository("hearth")
  assert.throws(
    () => validateReleaseManifest(manifest, repository, "1.2.0"),
    /Unexpected/u
  )
})

const publishedRelease = (version) => ({
  tag_name: `v${version}`,
  prerelease: version.includes("-nightly."),
})
const nightly = "1.2.0-nightly.20260930.120000"
const olderNightly = "1.2.0-nightly.20260929.120000"
const newerNightly = "1.2.0-nightly.20260930.130000"

test("nightly rolling tags never move backwards or replace an established stable", () => {
  for (const [versions, tags] of [
    [[olderNightly], ["latest-nightly", "latest"]],
    // Stable owns latest, also once this nightly was itself promoted.
    [["1.1.0", olderNightly], ["latest-nightly"]],
    [[nightly, "1.2.0"], ["latest-nightly"]],
    // A late retry of an older one, in its own line or behind a newer line.
    [[olderNightly, newerNightly], []],
    [["1.3.0-nightly.20260929.120000", nightly], []],
  ])
    assert.deepEqual(
      nightlyRollingTags(versions.map(publishedRelease), nightly),
      tags,
      versions.join(", ")
    )
})

test("stable promotion takes the newest nightly in its line and cannot roll back stable", () => {
  for (const [versions, error] of [
    [[nightly, "1.3.0"], /newer stable/u],
    [[nightly, newerNightly, olderNightly], /newest nightly/u],
    [[olderNightly], /existing nightly/u],
  ])
    assert.throws(
      () => validateStablePromotion(versions.map(publishedRelease), nightly),
      error
    )
  assert.equal(
    validateStablePromotion(
      ["1.3.0-nightly.20260930.130000", "1.1.0", nightly].map(publishedRelease),
      nightly
    ).tag_name,
    `v${nightly}`
  )
})
