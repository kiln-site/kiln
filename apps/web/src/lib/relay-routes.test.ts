import { expect, it } from "vite-plus/test"

import {
  needsControlReconnect,
  type RelayControlPolicy,
} from "@/lib/relay-routes"

it("keeps the active fallback unless a change affects its connection or promotes another route", () => {
  const proxy = {
    id: "b8070c49-e9de-44a2-91fc-e961618a716f",
    enabled: true,
    hostname: "proxy.example.com",
    port: 443,
  }
  const direct = { id: "hearth", enabled: true } as const
  const outbound = { id: "relay", enabled: true } as const
  const standby = {
    ...proxy,
    id: "d8760c49-e9de-44a2-91fc-e961618a716f",
    port: 8443,
  }
  const before: RelayControlPolicy = {
    controlDial: "hearth",
    controlFallback: true,
    controlRoutes: [proxy, direct, outbound],
  }
  const reconnect = (controlRoutes: RelayControlPolicy["controlRoutes"]) =>
    needsControlReconnect(before, { ...before, controlRoutes }, direct.id)

  expect(reconnect([proxy, direct, standby, outbound])).toBe(false)
  expect(reconnect([direct, outbound])).toBe(false)
  expect(reconnect([standby, proxy, direct, outbound])).toBe(true)
  expect(reconnect([proxy, { ...direct, enabled: false }, outbound])).toBe(true)
  expect(reconnect([proxy, direct, { ...outbound, enabled: false }])).toBe(true)
})
