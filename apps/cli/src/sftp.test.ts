import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, it } from "@effect/vitest"
import { Cause, Effect, Exit } from "effect"
import { Server, utils } from "ssh2"

import type { KilnSession } from "./config.js"
import { downloadSftpFileEffect } from "./sftp.js"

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
    if (
      !(utils.parseKey(candidate.private) instanceof Error) &&
      !(utils.parseKey(candidate.public) instanceof Error)
    ) {
      return candidate.private
    }
  }
  throw new Error("Could not generate a valid Ed25519 test host key")
})()

describe("CLI SFTP transfers", () => {
  it("never sends the token to a server with an unexpected host key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "kiln-cli-sftp-"))
    const attempts: Array<string> = []
    const server = new Server({ hostKeys: [hostKey] }, (client) => {
      client.on("error", () => undefined)
      client.on("authentication", (context) => {
        attempts.push(context.method)
        context.reject()
      })
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    try {
      const exit = await Effect.runPromiseExit(
        downloadSftpFileEffect({
          connection: {
            host: "127.0.0.1",
            hostKeyFingerprint: `SHA256:${Buffer.alloc(32).toString("base64")}`,
            port: (server.address() as AddressInfo).port,
            root: "/srv/kiln/instances/test/root",
            username: "test@example.test",
          },
          force: false,
          localPath: join(directory, "download"),
          remotePath: "server.jar",
          session,
        })
      )

      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        assert.propertyVal(
          Cause.squash(exit.cause),
          "code",
          "sftp_host_key_mismatch"
        )
      }
      assert.deepStrictEqual(attempts, [])
    } finally {
      server.close()
      await rm(directory, { force: true, recursive: true })
    }
  })
})
