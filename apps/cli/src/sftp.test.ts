import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, it } from "@effect/vitest"
import type { CliSftp } from "@workspace/contracts"
import { Cause, Effect, Exit } from "effect"
import { Server, utils, type Connection } from "ssh2"
import { afterEach, beforeEach } from "vite-plus/test"

import type { KilnSession } from "./config.js"
import {
  chmodSftpEffect,
  downloadSftpFileEffect,
  uploadSftpFileEffect,
} from "./sftp.js"

const root = "/srv/kiln/instances/test/root"
const session: KilnSession = {
  profile: "test",
  token: "kiln_cli_sftp_secret",
  url: "https://kiln.example.test",
}

// ssh2 sometimes serializes an Ed25519 key it cannot parse back, so retry
// until both halves parse, as the Relay does for its own host key.
const hostKey = (() => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = utils.generateKeyPairSync("ed25519")
    const parsed = utils.parseKey(candidate.private)
    if (
      !(parsed instanceof Error) &&
      !(utils.parseKey(candidate.public) instanceof Error)
    ) {
      return { ...candidate, publicSSH: parsed.getPublicSSH() }
    }
  }
  throw new Error("Could not generate a valid Ed25519 test host key")
})()
const hostKeyFingerprint = `SHA256:${createHash("sha256")
  .update(hostKey.publicSSH)
  .digest("base64")}`

// An in-process Relay SFTP endpoint that records the connections and
// passwords it receives. With `serving`, it signs the session's token in
// and serves one file of that content, whose reading breaks off after the
// first part when `breaks` is set.
async function startRelaySftp(serving?: {
  readonly content: string
  readonly breaks: boolean
}) {
  const passwords: Array<string> = []
  const clients: Array<Connection> = []

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    clients.push(client)
    client.on("error", () => undefined)
    client.on("authentication", (context) => {
      if (context.method !== "password") {
        context.reject(["password"])
        return
      }
      passwords.push(context.password)
      if (serving && context.password === session.token) context.accept()
      else context.reject()
    })
    client.on("session", (accept) => {
      accept().on("sftp", (acceptSftp) => {
        const sftp = acceptSftp()
        const content = Buffer.from(serving?.content ?? "")
        const handle = Buffer.from("file")
        sftp.on("OPEN", (id) => sftp.handle(id, handle))
        sftp.on("FSTAT", (id) =>
          sftp.attrs(id, {
            atime: 0,
            gid: 0,
            mode: 0o100644,
            mtime: 0,
            size: content.length,
            uid: 0,
          })
        )
        sftp.on("READ", (id, _handle, offset, length) => {
          if (offset >= content.length) {
            sftp.status(id, utils.sftp.STATUS_CODE.EOF)
          } else if (serving?.breaks && offset > 0) {
            sftp.status(id, utils.sftp.STATUS_CODE.FAILURE)
          } else {
            sftp.data(
              id,
              content.subarray(offset, offset + Math.min(length, 4))
            )
          }
        })
        sftp.on("CLOSE", (id) => sftp.status(id, utils.sftp.STATUS_CODE.OK))
      })
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const connection: typeof CliSftp.Type = {
    host: "127.0.0.1",
    hostKeyFingerprint,
    port: (server.address() as AddressInfo).port,
    root,
    username: "test@example.test",
  }
  return {
    clients,
    close: () => {
      clients.forEach((client) => client.end())
      server.close()
    },
    connection,
    passwords,
  }
}

let directory = ""
let relay: Awaited<ReturnType<typeof startRelaySftp>> | undefined

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kiln-cli-sftp-"))
})

afterEach(async () => {
  relay?.close()
  relay = undefined
  await rm(directory, { force: true, recursive: true })
})

function defectCode(exit: Exit.Exit<unknown, unknown>) {
  if (Exit.isSuccess(exit)) return "success"
  const error = Cause.squash(exit.cause) as { code?: string }
  return error.code
}

describe("CLI SFTP transfers", () => {
  it("rejects remote paths that escape the server root before connecting", async () => {
    relay = await startRelaySftp()
    const source = join(directory, "source.jar")
    await writeFile(source, "contents")

    for (const remotePath of ["../../etc/passwd", "plugins/../../x", ""]) {
      const upload = await Effect.runPromiseExit(
        uploadSftpFileEffect({
          connection: relay.connection,
          localPath: source,
          remotePath: remotePath || " ",
          session,
        })
      )
      const download = await Effect.runPromiseExit(
        downloadSftpFileEffect({
          connection: relay.connection,
          force: false,
          localPath: join(directory, "download"),
          remotePath,
          session,
        })
      )
      const chmod = await Effect.runPromiseExit(
        chmodSftpEffect({
          connection: relay.connection,
          mode: 0o755,
          remotePaths: ["start.sh", remotePath],
          session,
        })
      )
      assert.strictEqual(defectCode(upload), "invalid_arguments", remotePath)
      assert.strictEqual(defectCode(download), "invalid_arguments", remotePath)
      assert.strictEqual(defectCode(chmod), "invalid_arguments", remotePath)
    }
    assert.strictEqual(relay.clients.length, 0)
  })

  it("never sends the token to a server with an unexpected host key", async () => {
    relay = await startRelaySftp()

    const exit = await Effect.runPromiseExit(
      downloadSftpFileEffect({
        force: false,
        connection: {
          ...relay.connection,
          hostKeyFingerprint: `SHA256:${Buffer.alloc(32).toString("base64")}`,
        },
        localPath: join(directory, "download"),
        remotePath: "server.jar",
        session,
      })
    )

    assert.strictEqual(defectCode(exit), "sftp_host_key_mismatch")
    assert.deepStrictEqual(relay.passwords, [])
  })

  it("says a refused connection was refused, rather than only its system code", async () => {
    relay = await startRelaySftp()
    const { connection } = relay
    // Nothing listens there any more, so the connection is refused.
    relay.close()
    relay = undefined
    const source = join(directory, "source.jar")
    await writeFile(source, "contents")

    const exit = await Effect.runPromiseExit(
      uploadSftpFileEffect({
        connection,
        localPath: source,
        remotePath: "plugins/source.jar",
        session,
      })
    )

    assert.strictEqual(defectCode(exit), "sftp_connection_refused")
  })

  it("says a server that hung up before signing in closed the connection", async () => {
    // It answers as an SSH server would, then hangs up without an error.
    const server = createServer((socket) => {
      socket.end("SSH-2.0-OpenSSH_9.6\r\n")
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const source = join(directory, "source.jar")
    await writeFile(source, "contents")

    try {
      const exit = await Effect.runPromiseExit(
        uploadSftpFileEffect({
          connection: {
            host: "127.0.0.1",
            hostKeyFingerprint,
            port: (server.address() as AddressInfo).port,
            root,
            username: "test@example.test",
          },
          localPath: source,
          remotePath: "plugins/source.jar",
          session,
        })
      )

      assert.strictEqual(defectCode(exit), "sftp_connection_closed")
    } finally {
      server.close()
    }
  })

  it("replaces a file only when the download is whole, and with --force", async () => {
    const local = join(directory, "server.properties")
    await writeFile(local, "kept")
    const download = (force: boolean) =>
      Effect.runPromiseExit(
        downloadSftpFileEffect({
          connection: relay!.connection,
          force,
          localPath: local,
          remotePath: "server.properties",
          session,
        })
      )

    // A transfer that breaks off leaves the file as it was, and no part.
    relay = await startRelaySftp({ content: "motd=downloaded", breaks: true })
    assert.strictEqual(defectCode(await download(true)), "sftp_failed")
    assert.strictEqual(await readFile(local, "utf8"), "kept")
    assert.deepStrictEqual(await readdir(directory), ["server.properties"])
    relay.close()

    relay = await startRelaySftp({ content: "motd=downloaded", breaks: false })
    assert.strictEqual(defectCode(await download(false)), "local_file_exists")
    assert.strictEqual(await readFile(local, "utf8"), "kept")
    assert.strictEqual(defectCode(await download(true)), "success")
    assert.strictEqual(await readFile(local, "utf8"), "motd=downloaded")
    assert.strictEqual((await stat(local)).mode & 0o777, 0o600)
    assert.deepStrictEqual(await readdir(directory), ["server.properties"])
  })
})
