import { expect, it } from "vite-plus/test"

import { distinctImages, removableImages } from "./docker-image-retention.js"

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

it("drops only a superseded deployment tag when the same build has several names", () => {
  const appId = "b".repeat(12)
  const tag = (id: string) => `kiln-app-${appId}:${id}`
  const old = "20261213000001",
    recent = "20261213000002"
  const image = { Id: "shared", Labels: { "kiln.app.id": appId } }
  const images = distinctImages(
    [tag(old), tag(recent), "personal:latest"].map((name) => ({
      ...image,
      RepoTags: [name],
    }))
  )
  const result = removableImages(
    {
      ...host,
      images,
      deployments: [old, recent].map((deploymentId, finishedAt) => ({
        appId,
        deploymentId,
        imageId: image.Id,
        finishedAt,
        failed: 0,
      })),
      kilnUpdates: { kept: new Set(), named: new Set() },
      records: [],
    },
    { ...rules, retention: { [appId]: 1 } }
  )
  expect(result.map((r) => r.tags)).toEqual([[tag(old)]])
})

it("protects an unrecorded cache hit during cleanup even on an App's first build", () => {
  const appId = "a".repeat(12)
  const tag = (stamp: string) => `kiln-app-${appId}:${stamp}`
  const fresh = tag("20261212123001")
  const old = tag("20261210123001")
  const cache = { Id: "cache", Created: 1, Labels: { "kiln.app.id": appId } }
  const facts = {
    ...host,
    now: Date.UTC(2026, 11, 12, 12, 31),
    images: [{ ...cache, RepoTags: [fresh] }],
    kilnUpdates: { kept: new Set<string>(), named: new Set<string>() },
    records: [],
  }
  expect(removableImages(facts, { ...rules, unknownImages: true })).toEqual([])
  const result = removableImages(
    {
      ...facts,
      records: [{ imageId: "cache", owner: "app:" + appId, lastUsedAt: 1 }],
      images: [{ ...cache, RepoTags: [old, fresh] }],
    },
    rules
  )
  expect(result.map((r) => r.tags)).toEqual([[old]])
})
