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

  it("matches an instance's label exactly, and writes its name as it is", () => {
    const config = logDrainConfig(input("Costs $1 or $name", "secret", "loki"))
    // Alloy expands `$1` in what a rule writes, and `$$` is a dollar sign.
    expect(config).toContain(JSON.stringify("Costs $$1 or $$name"))
    const matcher = /regex {9}= ("old.*")/u.exec(config)?.[1]
    const regex = new RegExp(`^(?:${JSON.parse(matcher ?? '""')})$`, "u")
    expect([regex.test("old.id"), regex.test("oldXid")]).toEqual([true, false])
  })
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

describe("whose containers are sent", () => {
  const ours = (otherContainers: boolean): Partial<LogDrainConfigInput> => ({
    drain: {
      auth: { kind: "none" },
      otherContainers,
      protocol: "loki",
      tenantId: null,
    },
  })
  const app = { "kiln.app.id": "0123456789ac", "kiln.app.service": "app" }
  const theirs = { ...app, "kiln.relay.owner": "theirs" }

  it("takes another Relay's on the host for ones Kiln doesn't manage", () => {
    const container = { labels: theirs, name: "theirs-app" }
    expect(sent(ours(false), container)).toBeNull()
    expect(sent(ours(true), container)).toEqual({
      container_name: "theirs-app",
      service_name: "theirs-app",
      service_namespace: "docker",
    })
    expect(
      sent(ours(false), {
        labels: { "io.kiln.component": "relay" },
        name: "their-relay",
      })
    ).toBeNull()
  })

  it("leaves out all but its own on a host it shares", () => {
    const shared = { ...ours(true), resourceNamespace: "mine" }
    expect(sent(shared, { labels: app, name: "app" })).toBeNull()
    expect(sent(shared, { labels: theirs, name: "theirs-app" })).toBeNull()
    expect(sent(shared, { name: "unrelated" })).toBeNull()
    expect(
      sent(shared, {
        labels: { ...app, "kiln.relay.owner": "mine" },
        name: "mine-app",
      })
    ).toMatchObject({ service_namespace: "app" })
  })

  it("always has the Relay itself and its installation's Hearth", () => {
    for (const resourceNamespace of [null, "mine"]) {
      const change = { ...ours(false), resourceNamespace }
      expect(sent(change, { name: "kiln-relay" })).toMatchObject({
        service_namespace: "kiln",
      })
      expect(
        sent(change, {
          labels: { "io.kiln.installation": "installation" },
          name: "hearth",
        })
      ).toMatchObject({ service_namespace: "kiln" })
    }
  })
})
