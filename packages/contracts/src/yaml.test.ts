import { Result } from "effect"
import { assert, describe, it } from "vite-plus/test"

import { parseYaml } from "./yaml"

// Bricks, catalogs and Kiln files are YAML from anywhere, read untrusted.

describe("parseYaml", () => {
  it("refuses aliases that expand past what Kiln would ever read", () => {
    // Each level is nine of the one before: 9^8 values from a few hundred bytes.
    let text = "a0: &a0 [x, x, x, x, x, x, x, x, x]\n"
    for (let level = 1; level <= 7; level += 1) {
      const previous = Array(9)
        .fill(`*a${level - 1}`)
        .join(", ")
      text += `a${level}: &a${level} [${previous}]\n`
    }
    const parsed = parseYaml(text)
    assert.isTrue(Result.isFailure(parsed))
  })

  it("reads aliases a file reuses within reason", () => {
    const parsed = parseYaml(
      "defaults: &defaults {memory: 512M}\nweb: *defaults\nworker: *defaults\n"
    )
    assert.deepEqual(Result.getOrThrow(parsed), {
      defaults: { memory: "512M" },
      web: { memory: "512M" },
      worker: { memory: "512M" },
    })
  })

  it("refuses a key given twice", () => {
    assert.isTrue(Result.isFailure(parseYaml("image: a\nimage: b\n")))
  })
})
