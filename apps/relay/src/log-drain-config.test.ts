import { describe, expect, it } from "vite-plus/test"

import { logDrainConfig, type LogDrainConfigInput } from "./log-drain-config.js"

const input = (
  name: string,
  secret: string,
  protocol: "loki" | "otlp"
): LogDrainConfigInput => ({
  containerName: "kiln-log-drain",
  drain: {
    auth:
      protocol === "otlp"
        ? { kind: "bearer", token: secret }
        : { kind: "basic", password: secret, username: name },
    otherContainers: true,
    protocol,
    tenantId: protocol === "otlp" ? null : name,
  },
  instances: [{ id: "0123456789ab", key: "old.id", name }],
  relayName: name,
  resourceNamespace: null,
  serverIdLabel: "kiln.server.id",
  systemLogs: null,
  url: "https://logs.example.com",
})

// What Alloy reads apart from its strings.
const syntax = (config: string) =>
  config.replaceAll(/"(?:[^"\\]|\\.)*"/gu, '""')

describe("the collector's configuration", () => {
  it.each(["loki", "otlp"] as const)(
    "takes names and secrets as text, never as configuration (%s)",
    (protocol) => {
      const hostile =
        '"\n} // \\" ` \\\n local.file "x" { filename = "/etc/shadow" } ${env.A} 🔥'.replaceAll(
          "\n",
          " "
        )
      expect(syntax(logDrainConfig(input(hostile, hostile, protocol)))).toBe(
        syntax(logDrainConfig(input("Website", "secret", protocol)))
      )
    }
  )

  it("matches an instance's label exactly, and writes its name as it is", () => {
    const config = logDrainConfig(input("Costs $1 or $name", "secret", "loki"))
    // Alloy expands `$1` in what a rule writes, and `$$` is a dollar sign.
    expect(config).toContain(JSON.stringify("Costs $$1 or $$name"))
    const matcher = /regex {9}= ("old.*")/u.exec(config)?.[1]
    const regex = new RegExp(`^(?:${JSON.parse(matcher ?? '""')})$`, "u")
    expect([regex.test("old.id"), regex.test("oldXid")]).toEqual([true, false])
  })
})
