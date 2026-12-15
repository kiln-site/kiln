import { describe, expect, it } from "vite-plus/test"

import { loadConfig } from "./config.js"

describe("loadConfig", () => {
  it("cannot enable development transport or SFTP auth in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).not.toThrow()
    expect(() =>
      loadConfig({
        KILN_RELAY_TLS_MODE: "development",
        NODE_ENV: "production",
      })
    ).toThrow()

    expect(() =>
      loadConfig({
        KILN_RELAY_SFTP_DEV_AUTH: "true",
        NODE_ENV: "production",
      })
    ).toThrow()
  })
})
