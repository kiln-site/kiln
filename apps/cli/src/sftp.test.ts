import { createHash } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, it } from "@effect/vitest"
import type { CliSftp } from "@workspace/contracts"
import { Cause, Effect, Exit, Fiber } from "effect"
import { Server, utils, type Connection } from "ssh2"
import { afterEach, beforeEach } from "vite-plus/test"

import type { KilnSession } from "./config.js"
import { downloadSftpFileEffect, uploadSftpFileEffect } from "./sftp.js"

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
// first part when `breaks` is set, and is never answered when `stalls` is.
// With `missing`, nothing is at any path; with `drops`, the connection is
// lost at the first read.
async function startRelaySftp(serving?: {
  readonly content: string
  readonly breaks: boolean
  readonly stalls?: boolean
  readonly missing?: boolean
  readonly drops?: boolean
}) {
  const passwords: Array<string> = []
  const clients: Array<Connection> = []
  let markReading: () => void = () => undefined
  const reading = new Promise<void>((resolve) => {
    markReading = resolve
  })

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
        sftp.on("OPEN", (id) =>
          serving?.missing
            ? sftp.status(id, utils.sftp.STATUS_CODE.NO_SUCH_FILE)
            : sftp.handle(id, handle)
        )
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
          markReading()
          if (serving?.drops) client.end()
          if (serving?.stalls || serving?.drops) return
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
    reading,
  }
}

let directory = ""
let relay: Awaited<ReturnType<typeof startRelaySftp>> | undefined
const openFile = fs.open

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "kiln-cli-sftp-"))
})

afterEach(async () => {
  fs.open = openFile
  relay?.close()
  relay = undefined
  await rm(directory, { force: true, recursive: true })
})

function failureOf(exit: Exit.Exit<unknown, unknown>) {
  assert.isTrue(Exit.isFailure(exit))
  const { code, retryable } = Cause.squash(
    (exit as Exit.Failure<unknown, unknown>).cause
  ) as { code?: string; retryable?: boolean }
  return { code, retryable }
}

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
      assert.strictEqual(defectCode(upload), "invalid_arguments", remotePath)
      assert.strictEqual(defectCode(download), "invalid_arguments", remotePath)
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

    assert.strictEqual(defectCode(exit), "sftp_failed")
    assert.deepStrictEqual(relay.passwords, [])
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
  it("leaves no part behind when a download is interrupted", async () => {
    relay = await startRelaySftp({
      content: "motd=downloaded",
      breaks: false,
      stalls: true,
    })
    const local = join(directory, "server.properties")
    // The local filesystem as the SSH client reaches it, where opening a
    // part takes until the download has ended.
    let release: () => void = () => undefined
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let markOpening: () => void = () => undefined
    const opening = new Promise<void>((resolve) => {
      markOpening = resolve
    })
    const opened: Array<Promise<void>> = []
    const open = openFile as (...args: Array<unknown>) => void
    fs.open = ((...args: Array<unknown>) => {
      if (!String(args[0]).includes(".kiln-part-")) return open(...args)
      const callback = args.pop() as (...result: Array<unknown>) => void
      opened.push(
        released.then(
          () =>
            new Promise<void>((resolve) =>
              open(...args, (...result: Array<unknown>) => {
                callback(...result)
                resolve()
              })
            )
        )
      )
      markOpening()
    }) as typeof fs.open

    const fiber = Effect.runFork(
      downloadSftpFileEffect({
        connection: relay.connection,
        force: false,
        localPath: local,
        remotePath: "server.properties",
        session,
      })
    )
    await Promise.race([relay.reading, opening])
    await Effect.runPromise(Fiber.interrupt(fiber))
    release()
    await Promise.all(opened)

    assert.deepStrictEqual(await readdir(directory), [])
  })
  it("says retrying may help only when it can", async () => {
    const source = join(directory, "plugin.jar")
    await writeFile(source, "contents")
    const transfers = () =>
      Promise.all([
        Effect.runPromiseExit(
          downloadSftpFileEffect({
            connection: relay!.connection,
            force: false,
            localPath: join(directory, "nothere.bin"),
            remotePath: "nothere.bin",
            session,
          })
        ),
        Effect.runPromiseExit(
          uploadSftpFileEffect({
            connection: relay!.connection,
            localPath: source,
            remotePath: "missing-folder/plugin.jar",
            session,
          })
        ),
      ])

    // Nothing is at the path, or the folder it goes in isn't there.
    relay = await startRelaySftp({ content: "", breaks: false, missing: true })
    for (const exit of await transfers()) {
      assert.deepStrictEqual(failureOf(exit), {
        code: "not_found",
        retryable: false,
      })
    }
    relay.close()

    // The connection is lost partway.
    relay = await startRelaySftp({
      content: "contents",
      breaks: false,
      drops: true,
    })
    const [download] = await transfers()
    assert.deepStrictEqual(failureOf(download!), {
      code: "sftp_failed",
      retryable: true,
    })
    assert.deepStrictEqual(await readdir(directory), ["plugin.jar"])
  })
})
