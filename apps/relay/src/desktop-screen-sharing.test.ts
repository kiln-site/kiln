import { createServer, type Server } from "node:http"
import { createServer as createTcpServer } from "node:net"
import type { AddressInfo, Server as TcpServer, Socket } from "node:net"

import { afterEach, describe, expect, it, vi } from "vite-plus/test"
import { WebSocket } from "ws"

vi.mock("./command.js", () => import("./test/docker.js"))

import { ScreenSharingDesktop } from "./desktop-screen-sharing.js"
import { DesktopUnavailableError } from "./desktop-backend.js"
import { VoxlDesktop } from "./desktop-voxl.js"
import { Desktop } from "./desktop.js"
import { OperationLanes } from "./operation-lanes.js"
import { fakeDocker } from "./test/docker.js"
import { relayHarness } from "./test/relay.js"

const servers: Array<Server | TcpServer> = []
const sockets: Array<Socket> = []

afterEach(async () => {
  fakeDocker.info = {}
  for (const socket of sockets.splice(0)) socket.destroy()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          if (!server.listening) return resolve(undefined)
          if ("closeAllConnections" in server) server.closeAllConnections()
          server.close(resolve)
        })
    )
  )
})

const listen = (server: Server | TcpServer) =>
  new Promise<number>((resolve) => {
    servers.push(server)
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port)
    )
  })

// Stands in for Screen Sharing: greets as a VNC server does, and echoes.
async function fakeVnc(greeting = "RFB 003.889\n") {
  const received: Array<string> = []
  const server = createTcpServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => undefined)
    socket.write(greeting)
    socket.on("data", (data) => {
      received.push(data.toString())
      socket.write(data)
    })
  })
  return { port: await listen(server), received, server }
}

async function harness(
  port: number,
  voxlScript: () => Promise<string> = async () => {
    throw new Error("A Mac has no X11 session to find")
  }
) {
  const { config: relay } = await relayHarness()
  const config = {
    ...relay,
    desktopImage: "example/voxl:test",
    screenSharingAddress: { host: "127.0.0.1", port },
  }
  const lanes = new OperationLanes()
  const desktop = new Desktop(
    [
      new ScreenSharingDesktop(config, { runScript: async () => "" }, lanes),
      new VoxlDesktop(config, { runScript: voxlScript }),
    ],
    config,
    lanes
  )
  const server = createServer()
  desktop.attachServer(server)
  return { desktop, lanes, port: await listen(server) }
}

const onMac = () => {
  fakeDocker.info = { OperatingSystem: "OrbStack" }
}

// The first thing a stream sends, or null once it's turned away.
const firstMessage = (port: number, ticket: string, send?: string) =>
  new Promise<string | null>((resolve) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${port}/v1/desktop/${ticket}/ws`
    )
    socket.binaryType = "nodebuffer"
    let seen = ""
    socket.on("open", () => send && socket.send(Buffer.from(send)))
    socket.on("message", (data) => {
      seen += (data as Buffer).toString()
      if (!send || seen.includes(send)) {
        resolve(seen)
        socket.close()
      }
    })
    socket.on("error", () => resolve(null))
    socket.on("close", () => resolve(seen || null))
  })

describe("a Mac's desktop", () => {
  it("turns away a stream without a live ticket, or while paused", async () => {
    onMac()
    const vnc = await fakeVnc()
    const { desktop, lanes, port } = await harness(vnc.port)
    expect(await firstMessage(port, "a".repeat(43))).toBeNull()
    const { ticket } = await desktop.attach()
    lanes.setPaused(true)
    expect(await firstMessage(port, ticket)).toBeNull()
    expect(vnc.received).toEqual([])
    expect((await desktop.read()).status).toBe("paused")
  })

  it("respects a Relay with host access turned off", async () => {
    onMac()
    const vnc = await fakeVnc()
    const { config } = await relayHarness()
    const desktop = new Desktop(
      [
        new ScreenSharingDesktop(
          {
            ...config,
            screenSharingAddress: { host: "127.0.0.1", port: vnc.port },
          },
          { runScript: async () => "" },
          new OperationLanes()
        ),
      ],
      { hostAccess: false },
      new OperationLanes()
    )
    expect((await desktop.read()).status).toBe("disabled")
    await expect(desktop.attach()).rejects.toBeInstanceOf(
      DesktopUnavailableError
    )
  })
})
