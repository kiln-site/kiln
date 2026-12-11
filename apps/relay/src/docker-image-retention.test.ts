import { expect, it } from "vite-plus/test"

import { removableImages } from "./docker-image-retention.js"

it("removes old Kiln images listed by digest in RepoTags while preserving pins and rollback", () => {
  const repo = "registry.example:5000/kiln/relay"
  const pull = (hex: string) => `${repo}@sha256:${hex.repeat(64)}`
  const image = (Id: string, ...RepoTags: string[]) => ({
    Id,
    Labels: { "io.kiln.component": "relay" },
    RepoTags,
  })
  const owned = [
    image("old", pull("a")),
    image("rollback", pull("b")),
    image("mixed", pull("c"), `${repo}:stable`),
    image("pinned", `${repo}:nightly@sha256:${"d".repeat(64)}`),
    image("implicit", repo),
    image("malformed", `${repo}@invalid`),
  ]

  const removals = removableImages(
    {
      containers: [],
      deployments: [],
      desktopImageId: null,
      images: [...owned, image("foreign", pull("e"))],
      kilnUpdates: {
        kept: new Set(["rollback"]),
        named: new Set(owned.map((image) => image.Id)),
      },
      now: 0,
      ownsApp: () => null,
      records: [],
    },
    { kilnImages: true, unknownImages: false, unusedGraceMs: 0 }
  )

  expect(removals.map(({ image }) => image.Id)).toEqual(["old"])
})
