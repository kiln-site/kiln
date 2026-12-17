import { describe, expect, it } from "vite-plus/test"

import {
  compareLatestReleaseVersion,
  channelReleases,
  compareReleaseVersions,
  kilnImageChannel,
  orderKilnReleases,
} from "@/lib/release-version"

const publishedAt = new Map<string, string | null>([
  ["0.1.0-nightly.17", "2026-07-23T00:00:00.000Z"],
  ["0.1.0", "2026-07-24T00:00:00.000Z"],
  ["0.1.0-nightly.19", "2026-07-25T00:00:00.000Z"],
])

describe("release version ordering", () => {
  it("orders different release lines numerically", () => {
    const misleadingPublicationOrder = new Map(publishedAt)
    misleadingPublicationOrder.set(
      "0.2.0-nightly.1",
      "2026-07-22T00:00:00.000Z"
    )
    expect(
      compareReleaseVersions(
        "0.2.0-nightly.1",
        "0.1.0",
        misleadingPublicationOrder
      )
    ).toBe(1)
  })

  it("orders timestamp nightlies without relying on publication metadata", () => {
    const releases = [
      "0.1.0-nightly.20260726.051833",
      "0.1.0-nightly.20260726.155759",
      "0.1.0-nightly.20260725.201552",
    ].map((version) => ({ publishedAt: null, version }))

    expect(
      orderKilnReleases(releases).map((release) => release.version)
    ).toEqual([
      "0.1.0-nightly.20260726.155759",
      "0.1.0-nightly.20260726.051833",
      "0.1.0-nightly.20260725.201552",
    ])
  })
})

describe("scheduled Kiln updates", () => {
  // A stable release promoted from a nightly keeps the nightly's build and
  // version, and a newer nightly has shipped since.
  const promoted = "0.1.0-nightly.20260723.000000"
  const feed = orderKilnReleases([
    {
      aliases: [promoted],
      channel: "stable" as const,
      publishedAt: "2026-07-24T00:00:00.000Z",
      version: "0.1.0",
    },
    {
      aliases: [],
      channel: "nightly" as const,
      publishedAt: "2026-07-30T00:00:00.000Z",
      version: "0.2.0-nightly.20260730.000000",
    },
  ])

  it("keep Kiln on :latest on stable releases, whatever its build is called", () => {
    const channel = kilnImageChannel("ghcr.io/kiln-site/hearth:latest")
    expect(channel).toBe("latest")
    const releases = channelReleases(channel!, feed)
    expect(releases[0]?.version).toBe("0.1.0")
    expect(compareLatestReleaseVersion(promoted, releases)).toBe(0)
  })

  it("move Kiln on :latest-nightly to the newest nightly", () => {
    const channel = kilnImageChannel("ghcr.io/kiln-site/hearth:latest-nightly")
    const releases = channelReleases(channel!, feed)
    expect(releases[0]?.version).toBe("0.2.0-nightly.20260730.000000")
    expect(compareLatestReleaseVersion(promoted, releases)).toBe(1)
  })

  it("follow nightlies on :latest until there's a stable release", () => {
    const nightlies = feed.filter((release) => release.channel === "nightly")
    expect(channelReleases("latest", nightlies)).toEqual(nightlies)
  })
})
