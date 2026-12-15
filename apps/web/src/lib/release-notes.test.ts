import { describe, expect, it } from "vite-plus/test"

import { parseReleaseNotes } from "./release-notes"

describe("parseReleaseNotes", () => {
  it("strips the attribution from conventional titles", () => {
    const { changes } = parseReleaseNotes(
      "* feat(bricks): run a database at any tag by @QarthO in https://github.com/acme/kiln/pull/1204",
    )
    expect(changes).toEqual([
      {
        group: "new",
        key: "pr:1204",
        pullRequest: 1204,
        scope: "bricks",
        title: "Run a database at any tag",
      },
    ])
  })

  it("strips the attribution from titles without a type", () => {
    const { changes } = parseReleaseNotes(
      "* Make dev networking portable by @QarthO in https://github.com/acme/kiln/pull/1206",
    )
    expect(changes).toEqual([
      {
        group: "other",
        key: "pr:1206",
        pullRequest: 1206,
        scope: null,
        title: "Make dev networking portable",
      },
    ])
  })

  it("accepts a short pull reference and a bot author", () => {
    const { changes } = parseReleaseNotes(
      "- Bump deps by @renovate[bot] in #12",
    )
    expect(changes[0]).toMatchObject({
      group: "other",
      pullRequest: 12,
      title: "Bump deps",
    })
  })

  it("keeps lines without attribution as written", () => {
    const { changes, hiddenCount } = parseReleaseNotes(
      "* ci: speed up builds\n* Something by hand",
    )
    expect(hiddenCount).toBe(1)
    expect(changes[0]).toMatchObject({
      group: "other",
      pullRequest: null,
      title: "Something by hand",
    })
  })
})
