import { expect, it } from "vite-plus/test"

import {
  deliveries,
  judgeDelivery,
  type Deliveries,
} from "./log-drain-delivery.js"

const metrics = (statuses: Record<string, number>, sent = 0) => {
  const read = deliveries(
    [
      "alloy_build_info 1",
      `loki_write_sent_entries_total{host="x"} ${sent}`,
      ...Object.entries(statuses).map(
        ([status, count]) =>
          `loki_write_request_duration_seconds_count{host="x",status_code="${status}"} ${count}`
      ),
    ].join("\n"),
    0
  )
  if (!read) throw new Error("Not the collector's metrics")
  return read
}

it("judges by what happened since the last look, and holds between tries", () => {
  let before: Deliveries | null = null
  let status: ReturnType<typeof judgeDelivery> = {
    problem: null,
    state: "waiting",
  }
  const look = (statuses: Record<string, number>) => {
    const current = metrics(statuses)
    status = judgeDelivery(before, current, status)
    before = current
    return status.state
  }
  expect(look({})).toBe("waiting")
  expect(look({ "204": 3 })).toBe("sending")
  // Nothing printed since.
  expect(look({ "204": 3 })).toBe("sending")
  expect(look({ "204": 3, "-1": 1 })).toBe("failing")
  // Waiting to try again isn't getting through.
  expect(look({ "204": 3, "-1": 1 })).toBe("failing")
  expect(look({ "204": 4, "-1": 1 })).toBe("sending")
  // Restarted, it counts from nothing again: one success is still one.
  expect(look({ "204": 1 })).toBe("sending")
  expect(look({ "401": 2 })).toBe("failing")
  expect(status.problem).toContain("401")
})

it("takes nothing for the collector's metrics that isn't", () => {
  expect(deliveries("", 0)).toBeNull()
  expect(deliveries("HTTP/1.0 503 Service Unavailable", 0)).toBeNull()
})
