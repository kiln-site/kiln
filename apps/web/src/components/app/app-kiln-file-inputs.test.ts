import {
  brickAnswers,
  redactedBrickInputs,
  type BrickInput,
} from "@workspace/contracts"
import { describe, expect, it } from "vite-plus/test"

import {
  askedKilnFileInputs,
  kilnFileAnswersProblem,
} from "./app-kiln-file-inputs"

// A Kiln file's questions as Hearth sends them: what a sensitive one holds
// is replaced, so a form that sent it back would set the secret to that.
const sent = redactedBrickInputs([
  { key: "region", label: "Region", type: "text", default: "eu" },
  { key: "token", label: "Token", type: "secret", default: "s3cret" },
  {
    key: "tier",
    label: "Tier",
    type: "select",
    sensitive: true,
    options: ["gold", "silver"],
  },
  { key: "session", label: "Session key", type: "secret", generate: true },
] satisfies Array<BrickInput>)

describe("a Kiln file's questions in a form", () => {
  it("never answers a sensitive question with what stood in for its value", () => {
    const asked = askedKilnFileInputs(sent)
    const answers = brickAnswers(asked, {})

    expect(answers).toEqual({ region: "eu" })
    expect(asked.find(({ key }) => key === "tier")?.options).toBeUndefined()
    // Left empty, the file's own default stands, so it isn't asked for.
    expect(
      kilnFileAnswersProblem(asked, { ...answers, tier: "gold" })
    ).toBeNull()
  })

  it("leaves a secret Kiln makes out, and an answered one free to stay", () => {
    const asked = askedKilnFileInputs(sent, new Set(["tier"]))

    expect(asked.map(({ key }) => key)).toEqual(["region", "token", "tier"])
    const answers = { region: "eu" }
    expect(kilnFileAnswersProblem(asked, answers)).toBeNull()
    expect(kilnFileAnswersProblem(askedKilnFileInputs(sent), answers)).toBe("")
  })
})
