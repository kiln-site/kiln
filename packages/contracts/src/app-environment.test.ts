import { describe, expect, it } from "vite-plus/test"

import {
  appEnvironmentHolds,
  appEnvironmentReserved,
  appEnvironmentUnreadLine,
  appEnvironmentVariables,
  changeAppEnvironment,
} from "./app-environment"

const written = [
  "# Mail",
  "SMTP_HOST=mail.example.test",
  "",
  'export GREETING="hello there"',
  "not a variable",
  "MODE=staging",
  "  # MODE=commented out",
  "MODE=production",
  "",
].join("\n")

const change = (
  environment: string,
  set: Record<string, string>,
  unset: ReadonlyArray<string> = []
) =>
  changeAppEnvironment(environment, {
    set: new Map(Object.entries(set)),
    unset,
  })

describe("an App's environment", () => {
  it("changes by variable, leaving every other line as it was written", () => {
    const changed = change(
      written,
      {
        MODE: "review",
        PADDED: " kept ",
        QUOTED: '"as is"',
        URL: "postgres://u:p@db/x?a=b#frag",
      },
      ["SMTP_HOST"]
    )
    expect(changed).toEqual({
      environment: [
        "# Mail",
        "",
        'export GREETING="hello there"',
        "not a variable",
        // In the place of the first line that set it, the later one gone.
        "MODE=review",
        "  # MODE=commented out",
        'PADDED=" kept "',
        'QUOTED=""as is""',
        "URL=postgres://u:p@db/x?a=b#frag",
        "",
      ].join("\n"),
      set: ["MODE", "PADDED", "QUOTED", "URL"],
      unchanged: [],
      removed: ["SMTP_HOST"],
      notSet: [],
    })
    // What was set is what a container gets, whatever it holds.
    expect(
      Object.fromEntries(appEnvironmentVariables(changed.environment))
    ).toEqual({
      GREETING: "hello there",
      MODE: "review",
      PADDED: " kept ",
      QUOTED: '"as is"',
      URL: "postgres://u:p@db/x?a=b#frag",
    })
  })

  it("touches only the lines of the variables it changes", () => {
    // Nothing to change: the same text, however it was written.
    for (const [environment, set] of [
      [written, { MODE: "production", GREETING: "hello there" }],
      ["A=1\r\nB=2\r\n", { A: "1" }],
      ["A=1\n\n\n", { A: "1" }],
      ["A=1", { A: "1" }],
      ["", {}],
    ] as const) {
      expect(change(environment, set, ["NOPE"])).toEqual({
        environment,
        set: [],
        unchanged: Object.keys(set),
        removed: [],
        notSet: ["NOPE"],
      })
    }
    // A line keeps how it ended, and the file how it ends.
    expect(change("A=1\r\nB=2\r\n", { A: "3", C: "4" }).environment).toBe(
      "A=3\r\nB=2\r\nC=4\r\n"
    )
    expect(change("A=1\n\n\n", { B: "2" }).environment).toBe("A=1\nB=2\n\n\n")
    expect(change("A=1", { B: "2" }).environment).toBe("A=1\nB=2")
    expect(change("", { A: "" }).environment).toBe("A=\n")
    expect(change("A=1\nB=2\n", {}, ["A"]).environment).toBe("B=2\n")
    expect(change("A=1\n", {}, ["A"]).environment).toBe("")
    // Every line that set a variable goes with it.
    expect(change(written, {}, ["MODE"]).environment).toBe(
      [
        "# Mail",
        "SMTP_HOST=mail.example.test",
        "",
        'export GREETING="hello there"',
        "not a variable",
        "  # MODE=commented out",
        "",
      ].join("\n")
    )
  })

  // A stored format: whatever is accepted is read back as it was set, by
  // Hearth, the CLI and a Relay alike, and anything else is refused.
  it.each([
    ["plain", "value", true],
    ["empty", "", true],
    ["spaces around", "  padded  ", true],
    ["only spaces", "   ", true],
    ["quotes around", '"quoted"', true],
    ["single quotes around", "'quoted'", true],
    ["one quote", '"', true],
    ["unmatched quotes", "\"half'", true],
    ["a quote at one end", '"start', true],
    ["equals and hash", "a=b#c d", true],
    ["a tab inside and around", "\ta\tb\t", true],
    ["a vertical tab", "\va\vb\v", true],
    ["a form feed", "\fa\fb\f", true],
    ["a next line", "\u0085a\u0085b\u0085", true],
    ["a no-break space", " a ", true],
    ["a byte order mark", "﻿a﻿", true],
    ["unicode", "héllo wörld ☃ 🔥", true],
    ["a newline", "a\nb", false],
    ["a trailing newline", "a\n", false],
    ["a carriage return", "a\rb", false],
    ["a trailing carriage return", "a\r", false],
    ["a line separator", "a b", false],
    ["a paragraph separator", "a b", false],
    ["a NUL", "a\0b", false],
  ])("a value with %s is held: %s", (_, value, holds) => {
    expect(appEnvironmentHolds(value)).toBe(holds)
    if (!holds) return
    const saved = change("# Kept\nOTHER=1\n", { VALUE: value }).environment
    expect(appEnvironmentUnreadLine(saved)).toBeNull()
    expect(appEnvironmentVariables(saved).get("VALUE")).toBe(value)
    // And set again in place of itself.
    const again = change(saved, { VALUE: `${value}!` }).environment
    expect(appEnvironmentVariables(again).get("VALUE")).toBe(`${value}!`)
  })

  it("keeps a variable named like an object's own property", () => {
    const saved = change("", {
      // A computed key is its own, as a name from a request is.
      ["__proto__"]: "proto",
      constructor: "made",
      toString: "text",
      hasOwnProperty: "own",
    }).environment
    expect([...appEnvironmentVariables(saved)]).toEqual([
      ["__proto__", "proto"],
      ["constructor", "made"],
      ["toString", "text"],
      ["hasOwnProperty", "own"],
    ])
    expect(change(saved, {}, ["__proto__", "valueOf"])).toMatchObject({
      removed: ["__proto__"],
      notSet: ["valueOf"],
    })
  })

  // An environment saved before this reading was shared: the Relay never
  // gave a container `__proto__`, and still doesn't.
  it("keeps `__proto__` out of a container, as a Relay always has", () => {
    expect(appEnvironmentReserved("__proto__")).toBe(true)
    expect(appEnvironmentReserved("constructor")).toBe(false)
  })
})
