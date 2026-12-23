import { createServer, request } from "node:http"
import { hostname } from "node:os"
import type { AddressInfo } from "node:net"

import { describe, expect, it, onTestFinished, vi } from "vite-plus/test"

vi.mock("./command.js", () => import("./test/docker.js"))

import { DesktopUnavailableError } from "./desktop-backend.js"
import { VoxlDesktop } from "./desktop-voxl.js"
import { Desktop } from "./desktop.js"
import { OperationLanes } from "./operation-lanes.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness, TEST_NAMESPACE } from "./test/relay.js"

const x11 = [
  "displayManager=yes",
  "user=ada",
  "class=user",
  "desktop=GNOME",
  "status=x11",
  "uid=1000",
  "gid=1000",
  "display=:0",
  "xauthority=/run/user/1000/gdm/Xauthority",
  "pulse=yes",
].join("\n")

async function desktopReporting(script: string) {
  const harness = await relayHarness()
  const config = { ...harness.config, desktopImage: "example/voxl:test" }
  fakeDocker.addContainer({ name: hostname(), running: true })
  fakeDocker.images.set(config.desktopImage, {})
  return new Desktop(
    [new VoxlDesktop(config, { runScript: async () => script })],
    config,
    new OperationLanes()
  )
}

const streamer = () => fakeDocker.container(`${TEST_NAMESPACE}-kiln-desktop`)

describe("the node's desktop", () => {
  it("refuses a stream without a live ticket", async () => {
    const desktop = await desktopReporting(x11)
    const server = createServer()
    desktop.attachServer(server)
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    )
    onTestFinished(() => {
      server.close()
      server.closeAllConnections()
    })

    const status = await new Promise((resolve, reject) => {
      const handshake = request({
        headers: {
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
          upgrade: "websocket",
        },
        host: "127.0.0.1",
        path: `/v1/desktop/${"a".repeat(43)}/ws`,
        port: (server.address() as AddressInfo).port,
      })
      handshake.once("upgrade", (response) => resolve(response.statusCode))
      handshake.once("response", (response) => resolve(response.statusCode))
      handshake.once("error", reject)
      handshake.end()
    })
    expect(status).toBe(403)
  })

  // Each stands in for detection output a person's own processes shaped.
  it.each([
    `${x11}\nuid=0\ngid=0`,
    x11.replace("uid=1000", "uid=0"),
    x11.replace("display=:0", "display=:0/../../var/run"),
  ])("streams no session that reports what it can't be", async (script) => {
    const desktop = await desktopReporting(script)
    await expect(desktop.attach()).rejects.toBeInstanceOf(
      DesktopUnavailableError
    )
    expect(streamer()).toBeUndefined()
  })

  it("mounts no path a session made up, and listens only inside the Relay", async () => {
    const desktop = await desktopReporting(
      x11.replace("gdm/Xauthority", "../../docker.sock")
    )
    // How the streamer is made is all this looks at.
    fakeDocker.failNext({ command: "start" }, "not started")
    await expect(desktop.attach()).rejects.toThrow("not started")

    const mounts = streamer()?.mounts.map((mount) => mount.source)
    expect(mounts).toHaveLength(2)
    expect(mounts?.join(" ")).not.toContain("docker.sock")
    expect(streamer()?.networkMode).toMatch(/^container:/u)
    expect(streamer()?.portBindings).toEqual({})
    expect(streamer()?.cmd).toContain("--addr=127.0.0.1")
  })
})
