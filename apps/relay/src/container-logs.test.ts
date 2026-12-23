import { afterEach, expect, it } from "vite-plus/test"

import {
  currentContainerLogLimit,
  useContainerLogLimit,
  withLogLimit,
} from "./container-logs.js"

const before = currentContainerLogLimit()
afterEach(() => useContainerLogLimit(before))

interface Body {
  HostConfig?: {
    LogConfig?: { Config: Record<string, string>; Type: string }
  }
  Labels?: Record<string, string>
}
const create = (body: Body, driver = "json-file") =>
  withLogLimit(body, driver) as Body
const kept = (body: Body) => {
  const options = body.HostConfig?.LogConfig?.Config ?? {}
  return Number(options["max-size"]) * Number(options["max-file"])
}

it("bounds a container's logs, and one made again takes today's limit", () => {
  useContainerLogLimit("100m")
  const first = create({ HostConfig: {} })
  expect(kept(first)).toBe(100 * 1024 * 1024)

  useContainerLogLimit("50m")
  const again = create(first)
  expect(kept(again)).toBe(50 * 1024 * 1024)

  // Docker's own settings again, rather than the last limit for good.
  useContainerLogLimit("docker")
  expect(create(again).HostConfig?.LogConfig).toBeUndefined()
})

it("keeps what whoever defined a container said of its logs", () => {
  const configured: Array<{ Config: Record<string, string>; Type: string }> = [
    { Config: { "max-size": "1g" }, Type: "json-file" },
    { Config: {}, Type: "none" },
    { Config: { "loki-url": "https://example.com" }, Type: "loki" },
  ]
  for (const LogConfig of configured) {
    const body = { HostConfig: { LogConfig } }
    expect(create(body)).toEqual(body)
  }
})

it("gives no file options to a driver that would refuse them", () => {
  for (const driver of ["journald", "syslog", ""]) {
    const body = { HostConfig: {} }
    expect(create(body, driver)).toEqual(body)
  }
})
