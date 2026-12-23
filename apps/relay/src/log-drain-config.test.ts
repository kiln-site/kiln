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
  installationId: "installation",
  relayName: name,
  resourceNamespace: null,
  self: "kiln-relay",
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
})

// What becomes of a container under the generated rules, as Alloy applies
// them: its labels, or null for one that's left out.
function sent(
  change: Partial<LogDrainConfigInput>,
  container: { labels?: Record<string, string>; name: string }
): Record<string, string> | null {
  const config = logDrainConfig({
    ...input("Website", "secret", "loki"),
    ...change,
  })
  const section =
    /discovery\.relabel "containers" \{([\s\S]*?)\n\}\n/u.exec(config)?.[1] ??
    ""
  const labels: Record<string, string> = {
    __meta_docker_container_id: "f".repeat(64),
    __meta_docker_container_name: `/${container.name}`,
  }
  for (const [name, value] of Object.entries(container.labels ?? {})) {
    labels[
      `__meta_docker_container_label_${name.replaceAll(/[^a-zA-Z0-9_]/gu, "_")}`
    ] = value
  }
  for (const [, body = ""] of section.matchAll(/rule \{([\s\S]*?)\n {2}\}/gu)) {
    const field = (name: string) => {
      const value = new RegExp(`${name} += (.+)`, "u").exec(body)?.[1]
      return value === undefined ? undefined : (JSON.parse(value) as string)
    }
    const from = field("source_labels") as unknown as Array<string>
    const value = from.map((name) => labels[name] ?? "").join("")
    const match = new RegExp(`^(?:${field("regex")})$`, "u").exec(value)
    const action = field("action")
    if (action === "drop" ? match : action === "keep" && !match) return null
    if (action || !match) continue
    labels[field("target_label") ?? ""] = (field("replacement") ?? "$1")
      .replaceAll("$1", match[1] ?? "")
      .replaceAll("$$", "$")
  }
  return Object.fromEntries(
    Object.entries(labels).filter(
      ([name, value]) => value !== "" && !name.startsWith("__")
    )
  )
}

it("never sends another Relay's containers as its own", () => {
  const drain = {
    auth: { kind: "none" },
    protocol: "loki",
    tenantId: null,
  } as const
  const app = { "kiln.app.id": "0123456789ac", "kiln.app.service": "app" }
  const theirs = {
    labels: { ...app, "kiln.relay.owner": "theirs" },
    name: "theirs-app",
  }
  const alone = { drain: { ...drain, otherContainers: false } }
  expect(sent(alone, { labels: app, name: "app" })).not.toBeNull()
  expect(sent(alone, theirs)).toBeNull()

  // Sharing its host, it leaves them out even with other containers on.
  const sharing = {
    drain: { ...drain, otherContainers: true },
    resourceNamespace: "mine",
  }
  const mine = { ...app, "kiln.relay.owner": "mine" }
  expect(sent(sharing, { labels: mine, name: "mine-app" })).not.toBeNull()
  expect(sent(sharing, theirs)).toBeNull()
  expect(sent(sharing, { labels: app, name: "app" })).toBeNull()
  expect(sent(sharing, { name: "unrelated" })).toBeNull()
})
