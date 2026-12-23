import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import ssh2 from "ssh2"
import { describe, expect, it, onTestFinished } from "vite-plus/test"

import type { RelayConfig } from "./config.js"
import { attachSftpServer } from "./sftp-server.js"
import { testInstance, testRelayConfig } from "./test/fixtures.js"
import { OperationLanes } from "./operation-lanes.js"

const describeLinux = process.platform === "linux" ? describe : describe.skip
const allFileActions = [
  "instance.files.list",
  "instance.files.read",
  "instance.files.create",
  "instance.files.write",
]
const instanceId = "b".repeat(12)

// A Relay's SFTP server over one game server's folder, and what the Hearths
// connected to it say the person signing in may do there.
async function serve(options: {
  clientActions: Array<string>
  hearths?: Array<string>
  sftpDevAuthentication?: boolean
}) {
  const dataDirectory = await mkdtemp(resolve(tmpdir(), "kiln-sftp-test-"))
  onTestFinished(() => rm(dataDirectory, { force: true, recursive: true }))
  const directory = resolve(dataDirectory, "instances", instanceId)
  await mkdir(directory, { recursive: true })
  await writeFile(resolve(directory, "readable.txt"), "read only")
  const config: RelayConfig = {
    ...testRelayConfig(dataDirectory),
    host: "127.0.0.1",
    sftpDevAuthentication: options.sftpDevAuthentication ?? true,
    sftpPort: 0,
  }
  const server = await attachSftpServer({
    lanes: new OperationLanes(),
    clientActions: async () => options.clientActions,
    config,
    control: {
      requestClients: async () =>
        (options.hearths ?? ["hearth"]).map((clientId) => ({
          clientId,
          payload: {
            instances: [{ actions: allFileActions, id: instanceId }],
            userId: "user-test",
            username: "user@example.test",
          },
        })),
    },
    docker: {
      findInstance: async (id) =>
        id === instanceId ? testInstance({ id }) : null,
    },
  })
  onTestFinished(() => server.close())
  return server
}

describeLinux("Relay SFTP server", () => {
  it("allows no more than the Relay lets that Hearth do, whatever it grants", async () => {
    const server = await serve({
      clientActions: [
        "instance.sftp.connect",
        "instance.files.list",
        "instance.files.read",
      ],
    })
    const client = await connect(server.port, "dev123")
    try {
      const stream = await sftp(client)
      const readable = await sftpCall<Buffer>(
        stream,
        "readFile",
        `/${instanceId}/readable.txt`
      )
      expect(readable.toString()).toBe("read only")
      await expect(
        sftpCall(
          stream,
          "writeFile",
          `/${instanceId}/forbidden.txt`,
          Buffer.from("no")
        )
      ).rejects.toThrow()
    } finally {
      client.end()
    }
  })

  it("takes no development password in production", async () => {
    const server = await serve({
      clientActions: ["instance.sftp.connect", ...allFileActions],
      sftpDevAuthentication: false,
    })
    await expect(connect(server.port, "dev123")).rejects.toThrow(
      "All configured authentication methods failed"
    )
  })

  it("rejects an email claimed by more than one connected Hearth", async () => {
    const server = await serve({
      clientActions: ["instance.sftp.connect", ...allFileActions],
      hearths: ["hearth-one", "hearth-two"],
    })
    await expect(connect(server.port, "dev123")).rejects.toThrow(
      "All configured authentication methods failed"
    )
  })
})

function connect(port: number, password: string): Promise<ssh2.Client> {
  const client = new ssh2.Client()
  return new Promise((resolveConnect, reject) => {
    client.once("ready", () => resolveConnect(client))
    client.once("error", reject)
    client.connect({
      host: "127.0.0.1",
      hostVerifier: () => true,
      password,
      port,
      readyTimeout: 5_000,
      username: "user@example.test",
    })
  })
}

function sftp(client: ssh2.Client): Promise<ssh2.SFTPWrapper> {
  return new Promise((resolveSftp, reject) => {
    client.sftp((cause, stream) =>
      cause ? reject(cause) : resolveSftp(stream)
    )
  })
}

function sftpCall<T = void>(
  stream: ssh2.SFTPWrapper,
  method: string,
  ...arguments_: ReadonlyArray<unknown>
): Promise<T> {
  return new Promise((resolveCall, reject) => {
    const operation = stream[method as keyof ssh2.SFTPWrapper] as Function
    operation.call(
      stream,
      ...arguments_,
      (cause: Error | undefined, value: T) =>
        cause ? reject(cause) : resolveCall(value)
    )
  })
}
