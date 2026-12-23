import type { LogDrain, LogDrainWrite } from "@workspace/contracts/log-drain"
import { describe, expect, it } from "vite-plus/test"

import {
  relayTarget,
  withoutSecrets,
  withSavedSecrets,
  type LogDrainApp,
} from "./log-drain"

const saved: LogDrain = {
  destination: {
    auth: { kind: "basic", password: "saved-secret", username: "kiln" },
    kind: "loki",
    tenantId: null,
    url: "https://loki.example.com",
  },
  otherContainers: true,
  systemLogs: true,
}
// As the browser sends it back: it never had the password.
const edited = (url: string): LogDrainWrite => ({
  destination: {
    auth: { kind: "basic", password: null, username: "kiln" },
    kind: "loki",
    tenantId: null,
    url,
  },
  otherContainers: true,
  systemLogs: true,
})

describe("a log drain's saved credentials", () => {
  it("never reach the browser", () => {
    expect(JSON.stringify(withoutSecrets(saved))).not.toContain("saved-secret")
    expect(
      JSON.stringify(
        withoutSecrets({
          destination: {
            auth: { kind: "bearer", token: "saved-token" },
            kind: "loki",
            tenantId: null,
            url: "https://loki.example.com",
          },
          otherContainers: true,
          systemLogs: true,
        })
      )
    ).not.toContain("saved-token")
  })

  it("are kept for the address they were given for, and no other", () => {
    expect(
      withSavedSecrets(
        edited("https://loki.example.com/loki/api/v1/push"),
        saved
      )
    ).toMatchObject({ destination: { auth: { password: "saved-secret" } } })
    for (const url of [
      "https://loki.example.org",
      "http://loki.example.com",
      "https://loki.example.com:8443",
      "https://loki.example.com.example.org",
    ]) {
      expect(withSavedSecrets(edited(url), saved)).toBeNull()
    }
    expect(
      withSavedSecrets(edited("https://loki.example.com"), null)
    ).toBeNull()
  })
})

describe("where each Relay sends logs for an App", () => {
  const drain: LogDrain = {
    destination: { appId: "aaaaaaaaaaaa", kind: "app", listener: null },
    otherContainers: true,
    systemLogs: true,
  }
  const app: LogDrainApp = {
    id: "aaaaaaaaaaaa",
    listener: {
      port: 4318,
      protocol: "otlp",
      service: "collector",
      tokenVariable: "INGEST_TOKEN",
    },
    name: "Collector",
    problem: null,
    relayId: "home",
    relayName: "Home",
    token: "app-token",
    url: "https://otlp.example.com",
  }

  it("is private on its own Relay, and its public address from any other", () => {
    expect(relayTarget(drain, app, "home")).toMatchObject({
      kind: "send",
      target: { address: { appId: app.id, kind: "app" } },
    })
    expect(relayTarget(drain, app, "away")).toMatchObject({
      kind: "send",
      target: { address: { kind: "url", url: app.url } },
    })
  })

  it("stays as it was while the App's Relay is away, and stops when the App can't be reached", () => {
    expect(relayTarget(drain, { ...app, url: undefined }, "away").kind).toBe(
      "unknown"
    )
    expect(relayTarget(drain, { ...app, url: null }, "away").kind).toBe(
      "unreachable"
    )
    expect(relayTarget(drain, null, "home").kind).toBe("unreachable")
  })
})
