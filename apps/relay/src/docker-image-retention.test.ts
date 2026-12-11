import { expect, it } from "vite-plus/test"

import { removableImages } from "./docker-image-retention.js"

const repo = "registry.example:5000/kiln/relay"
const pull = (hex: string) => `${repo}@sha256:${hex.repeat(64)}`
const image = (Id: string, ...RepoTags: string[]) => ({
  Id,
  Labels: { "io.kiln.component": "relay" },
  RepoTags,
})
const rules = { kilnImages: true, unknownImages: false, unusedGraceMs: 0 }
const host = {
  containers: [],
  deployments: [],
  desktopImageId: null,
  now: 5000,
  ownsApp: () => null,
}

it("removes old Kiln images listed by digest in RepoTags while preserving pins and rollback", () => {
  // Docker lists the same pull in both fields. The update named it by digest.
  const old = { ...image("old", pull("a")), RepoDigests: [pull("a")] }
  const namedById = [
    image("rollback", pull("b")),
    image("mixed", pull("c"), `${repo}:stable`),
    image("pinned", `${repo}:nightly@sha256:${"d".repeat(64)}`),
    image("implicit", repo),
    image("malformed", `${repo}@invalid`),
  ]

  const removals = removableImages(
    {
      ...host,
      images: [old, ...namedById, image("foreign", pull("e"))],
      kilnUpdates: {
        kept: new Set(["rollback"]),
        named: new Set([pull("a"), ...namedById.map((image) => image.Id)]),
      },
      records: [],
    },
    rules
  )

  expect(removals.map(({ image }) => image.Id)).toEqual(["old"])
})

it("keeps the newest digest-only build when no rollback is recorded", () => {
  const removals = removableImages(
    {
      ...host,
      images: [
        { ...image("old", pull("a")), Created: 1 },
        { ...image("new", pull("b")), Created: 2 },
      ],
      kilnUpdates: { kept: new Set(), named: new Set() },
      records: [
        { imageId: "old", owner: "relay", lastUsedAt: 4000 },
        { imageId: "new", owner: "relay", lastUsedAt: 3000 },
      ],
    },
    rules
  )

  expect(removals.map(({ image }) => image.Id)).toEqual(["old"])
})
