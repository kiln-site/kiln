import { describe, expect, it } from "vite-plus/test"

import { healthCheckSchema } from "./health-check"

// An HTTP check becomes a shell command in the App's container, with its
// path in single quotes, so nothing in it may end them.
describe("an HTTP health check's path", () => {
  it.each(["/a'; touch /tmp/x; '", "/a b", '/"', "/a\nb", "/`id`", "a", "/\\"])(
    "refuses %j",
    (http) => {
      expect(healthCheckSchema.safeParse({ http, port: 80 }).success).toBe(
        false
      )
    }
  )
})
