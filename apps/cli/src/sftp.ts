import { stat } from "node:fs/promises"
import { basename, posix } from "node:path"

import type { CliSftp } from "@workspace/contracts"
import { Effect, Predicate, Schema } from "effect"
import { Client, utils } from "ssh2"
import type { SFTPWrapper } from "ssh2"

import type { KilnSession } from "./config.js"
import { saveDownload, writeChunk } from "./downloads.js"
import { commandError, exitCodes, systemCode } from "./errors.js"

const { STATUS_CODE } = utils.sftp

/**
 * Downloads a file, saved as every download is (`saveDownload`): whole, or
 * not at all.
 */
export const downloadSftpFileEffect = Effect.fn("cli.sftp.download")(
  function* (input: {
    connection: typeof CliSftp.Type
    force: boolean
    localPath: string
    remotePath: string
    session: KilnSession
  }) {
    const remotePath = resolveRemotePath(
      input.connection.root,
      input.remotePath
    )
    yield* saveDownload(input.localPath, input.force, (file) =>
      withSftp(input.session, input.connection, (sftp) =>
        Effect.gen(function* () {
          const handle = yield* sftpOperation<Buffer>("download", (done) =>
            sftp.open(remotePath, "r", done)
          )
          const { size } = yield* sftpOperation<{ size: number }>(
            "download",
            (done) => sftp.fstat(handle, done)
          )
          // As ssh2's fastGet reads, several parts at once, but into the
          // file the download owns rather than one it opens itself.
          const parts = Array.from(
            { length: Math.ceil(size / readSize) },
            (_, index) => index * readSize
          )
          yield* Effect.forEach(
            parts,
            (position) =>
              readPart(
                sftp,
                handle,
                position,
                Math.min(readSize, size - position)
              ).pipe(
                Effect.flatMap((part) =>
                  writeChunk(file, input.localPath, part, position)
                )
              ),
            { concurrency: concurrentReads, discard: true }
          )
          yield* sftpOperation("download", (done) => sftp.close(handle, done))
        })
      )
    )
    const details = yield* Effect.tryPromise({
      try: () => stat(input.localPath),
      catch: (cause) =>
        commandError({
          cause,
          code: "local_file_unavailable",
          message: `Could not read ${input.localPath} after downloading it.`,
        }),
    })
    return {
      bytes: details.size,
      localPath: input.localPath,
      remotePath: input.remotePath,
      transferred: true as const,
    }
  }
)

export const uploadSftpFileEffect = Effect.fn("cli.sftp.upload")(
  function* (input: {
    connection: typeof CliSftp.Type
    localPath: string
    remotePath: string
    session: KilnSession
  }) {
    const details = yield* Effect.tryPromise({
      try: () => stat(input.localPath),
      catch: (cause) =>
        commandError({
          cause,
          code: "local_file_unavailable",
          exitCode: 2,
          message: `Could not read ${input.localPath}.`,
        }),
    })
    if (!details.isFile()) {
      return yield* commandError({
        code: "invalid_arguments",
        exitCode: 2,
        message: "SFTP upload currently accepts one regular file.",
      })
    }
    const remotePath = resolveRemotePath(
      input.connection.root,
      input.remotePath || basename(input.localPath)
    )
    yield* withSftp(input.session, input.connection, (sftp) =>
      makeParents(sftp, input.connection.root, remotePath).pipe(
        Effect.andThen(
          sftpOperation("upload", (done) =>
            sftp.fastPut(input.localPath, remotePath, done)
          )
        )
      )
    )
    return {
      bytes: details.size,
      localPath: input.localPath,
      remotePath: input.remotePath || basename(input.localPath),
      transferred: true as const,
    }
  }
)

// chmod each path over one connection.
export const chmodSftpEffect = Effect.fn("cli.sftp.chmod")(function* (input: {
  connection: typeof CliSftp.Type
  mode: number
  remotePaths: ReadonlyArray<string>
  session: KilnSession
}) {
  const remotePaths = input.remotePaths.map((path) =>
    resolveRemotePath(input.connection.root, path)
  )
  yield* withSftp(input.session, input.connection, (sftp) =>
    Effect.forEach(
      remotePaths,
      (path) =>
        sftpOperation("chmod", (done) => sftp.chmod(path, input.mode, done)),
      { discard: true }
    )
  )
})

// mkdir -p the file's folders.
const makeParents = Effect.fnUntraced(function* (
  sftp: SFTPWrapper,
  root: string,
  remotePath: string
) {
  const parent = posix.dirname(remotePath)
  if (parent === root || (yield* existsAt(sftp, parent))) return
  let folder = root
  for (const segment of posix.relative(root, parent).split("/")) {
    folder = posix.join(folder, segment)
    if (yield* existsAt(sftp, folder)) continue
    yield* sftpOperation("upload", (done) => sftp.mkdir(folder, done))
  }
})

const existsAt = (sftp: SFTPWrapper, path: string) =>
  Effect.callback<boolean, ReturnType<typeof sftpError>>((resume) => {
    sftp.stat(path, (cause) => {
      if (!cause) {
        resume(Effect.succeed(true))
      } else if (
        "code" in cause &&
        (cause.code as unknown) === STATUS_CODE.NO_SUCH_FILE
      ) {
        resume(Effect.succeed(false))
      } else {
        resume(Effect.fail(sftpError("upload", cause)))
      }
    })
  })

/**
 * Why the CLI couldn't open an SFTP connection to a Relay, at the address
 * Hearth gave for it: what the SSH client reported, by its kind and its
 * system error's code, never its words.
 */
export class SftpConnectionError extends Schema.TaggedError<SftpConnectionError>()(
  "SftpConnectionError",
  {
    host: Schema.String,
    port: Schema.Number,
    reason: Schema.Literals([
      // Nothing took the connection there, from this network.
      "refused",
      // Nothing answered, or not in time.
      "timed_out",
      // No route to the address from this network.
      "unreachable",
      // The address's name didn't resolve.
      "host_not_found",
      // It closed the connection before SFTP was set up.
      "closed",
      // It refused the session's credential.
      "credential_refused",
      // It didn't show the host key Hearth gave, so it was never signed in to.
      "host_key_mismatch",
      // The SSH handshake failed otherwise.
      "handshake_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  }
) {}

type SftpConnectionReason = SftpConnectionError["reason"]

// What a socket's system error says of the connection, by its code.
const socketReasons: Record<string, SftpConnectionReason> = {
  ECONNREFUSED: "refused",
  ETIMEDOUT: "timed_out",
  EHOSTUNREACH: "unreachable",
  ENETUNREACH: "unreachable",
  EHOSTDOWN: "unreachable",
  EADDRNOTAVAIL: "unreachable",
  ENOTFOUND: "host_not_found",
  EAI_AGAIN: "host_not_found",
  EAI_NONAME: "host_not_found",
  EAI_FAIL: "host_not_found",
  ECONNRESET: "closed",
  EPIPE: "closed",
}

// The kind of failure ssh2 reports as `level` before the session is ready.
function connectionReason(
  cause: unknown,
  hostKeyRejected: boolean
): SftpConnectionReason {
  if (hostKeyRejected) return "host_key_mismatch"
  const level = Predicate.hasProperty(cause, "level") ? cause.level : null
  switch (level) {
    case "client-authentication":
      return "credential_refused"
    case "client-timeout":
      return "timed_out"
    case "client-dns":
      return "host_not_found"
    case "client-socket":
      return socketReasons[systemCode(cause) ?? ""] ?? "unreachable"
    default:
      return "handshake_failed"
  }
}

// Where the CLI tried, as an address: an IPv6 one in brackets.
const address = (host: string, port: number) =>
  `${host.includes(":") ? `[${host}]` : host}:${port}`

// What to try when the Relay's SFTP port can't be reached from here.
const unreachableHint = (port: number) =>
  [
    `Check that the Relay publishes port ${port}/tcp and that this network can reach that address.`,
    "The Relay advertises KILN_RELAY_HOST, or an address it discovers such as its public IP, which a network behind the same router often can't reach.",
    "Without SFTP, the Relay can download a file itself (`kiln files upload <id> <https-url>`), and `kiln files read` prints a text file through Hearth.",
  ].join(" ")

/** An SFTP connection's failure as the CLI reports it, with what to try. */
function connectionFailure(error: SftpConnectionError) {
  const where = address(error.host, error.port)
  const network = (code: string, message: string, retryable: boolean) =>
    commandError({
      cause: error.cause,
      code,
      exitCode: exitCodes.network,
      message,
      retryable,
      hint: unreachableHint(error.port),
    })
  switch (error.reason) {
    case "refused":
      return network(
        "sftp_connection_refused",
        `The Relay's SFTP at ${where} refused the connection from this network.`,
        false
      )
    case "timed_out":
      return network(
        "sftp_timeout",
        `The Relay's SFTP at ${where} didn't answer in time.`,
        true
      )
    case "unreachable":
      return network(
        "sftp_host_unreachable",
        `The Relay's SFTP at ${where} can't be reached from this network.`,
        false
      )
    case "host_not_found":
      return network(
        "sftp_host_not_found",
        `The Relay's SFTP host ${error.host} doesn't resolve from this network.`,
        true
      )
    case "closed":
      return network(
        "sftp_connection_closed",
        `The Relay's SFTP at ${where} closed the connection before it was set up.`,
        true
      )
    case "credential_refused":
      return commandError({
        cause: error.cause,
        code: "sftp_authentication_failed",
        exitCode: exitCodes.unauthenticated,
        message: `The Relay's SFTP at ${where} refused this profile's credential.`,
        hint: "Sign in again with `kiln login`, and check that your account may use this game server's files.",
      })
    case "host_key_mismatch":
      return commandError({
        cause: error.cause,
        code: "sftp_host_key_mismatch",
        message: `The SFTP server at ${where} didn't present the host key Hearth gave for the Relay, so the CLI didn't sign in.`,
        detail:
          "Something other than the Relay may be answering at that address, or the Relay's key changed since Hearth last heard from it.",
        hint: "Check that the address is the Relay's, and try again once the Relay has reconnected to Hearth.",
      })
    case "handshake_failed":
      return commandError({
        cause: error.cause,
        code: "sftp_failed",
        message: `The SFTP connection to ${where} couldn't be set up securely.`,
      })
  }
}

function withSftp<TResult>(
  session: KilnSession,
  connection: typeof CliSftp.Type,
  use: (
    sftp: SFTPWrapper
  ) => Effect.Effect<TResult, ReturnType<typeof sftpError>>
) {
  return Effect.acquireUseRelease(
    Effect.interruptible(connectEffect(session, connection)).pipe(
      Effect.catchTag("SftpConnectionError", (error) =>
        Effect.fail(connectionFailure(error))
      )
    ),
    (client) =>
      openSftpEffect(client).pipe(
        Effect.flatMap((sftp) =>
          use(sftp).pipe(Effect.ensuring(Effect.sync(() => sftp.end())))
        )
      ),
    (client) => Effect.sync(() => client.end())
  )
}

function connectEffect(session: KilnSession, connection: typeof CliSftp.Type) {
  return Effect.callback<Client, SftpConnectionError>((resume) => {
    const client = new Client()
    let settled = false
    // Set when the server's host key isn't the one Hearth gave, which ssh2
    // reports as a handshake failure like any other.
    let hostKeyRejected = false
    const ready = () => {
      if (settled) return
      settled = true
      removePendingListeners()
      client.on("error", ignoreError)
      resume(Effect.succeed(client))
    }
    const fail = (
      cause: Error,
      reason = connectionReason(cause, hostKeyRejected)
    ) => {
      if (settled) return
      settled = true
      removePendingListeners()
      client.on("error", ignoreError)
      client.destroy()
      resume(
        Effect.fail(
          new SftpConnectionError({
            cause,
            host: connection.host,
            port: connection.port,
            reason,
          })
        )
      )
    }
    const failed = (cause: Error) => fail(cause)
    // A server can close the connection before signing in without an
    // error, which also stops ssh2's own timeout.
    const closed = () =>
      fail(
        new Error("The SFTP server closed the connection before signing in."),
        hostKeyRejected ? "host_key_mismatch" : "closed"
      )
    const ignoreError = () => undefined
    const removePendingListeners = () => {
      client.off("error", failed)
      client.off("close", closed)
      client.off("ready", ready)
    }
    client.once("error", failed)
    client.once("close", closed)
    client.once("ready", ready)
    client.connect({
      host: connection.host,
      port: connection.port,
      username: connection.username,
      password: session.token,
      hostHash: "sha256",
      hostVerifier: (hash: string) => {
        const expected = hash === expectedHostHash(connection)
        hostKeyRejected = !expected
        return expected
      },
      keepaliveInterval: 10_000,
      readyTimeout: 15_000,
    })
    return Effect.sync(() => {
      if (settled) return
      settled = true
      removePendingListeners()
      client.on("error", ignoreError)
      client.destroy()
    })
  })
}

function openSftpEffect(client: Client) {
  return Effect.callback<SFTPWrapper, ReturnType<typeof sftpError>>(
    (resume) => {
      client.sftp((cause, sftp) =>
        cause
          ? resume(Effect.fail(sftpError("open session", cause)))
          : resume(Effect.succeed(sftp))
      )
    }
  )
}

function sftpOperation<A = void>(
  operation: string,
  run: (done: (cause: Error | null | undefined, result: A) => void) => void
) {
  return Effect.callback<A, ReturnType<typeof sftpError>>((resume) => {
    run((cause, result) =>
      cause
        ? resume(Effect.fail(sftpError(operation, cause)))
        : resume(Effect.succeed(result))
    )
  })
}

const readSize = 32_768
const concurrentReads = 64

// `length` bytes from `position`, in as many reads as the server answers
// them in.
const readPart = Effect.fnUntraced(function* (
  sftp: SFTPWrapper,
  handle: Buffer,
  position: number,
  length: number
) {
  const part = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const read = yield* sftpOperation<number>("download", (done) =>
      sftp.read(handle, part, filled, length - filled, position + filled, done)
    )
    if (read === 0) {
      return yield* commandError({
        code: "sftp_failed",
        message: "SFTP download failed.",
        detail: "The file got shorter while it was downloading.",
        retryable: true,
      })
    }
    filled += read
  }
  return part
})

function resolveRemotePath(root: string, remotePath: string): string {
  const segments = remotePath.replace(/^\/+|\/+$/gu, "").split("/")
  if (
    !remotePath.trim() ||
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\0")
    )
  ) {
    throw commandError({
      code: "invalid_arguments",
      exitCode: 2,
      message: "Remote paths must stay within the server root.",
    })
  }
  return posix.join(root, ...segments)
}

function expectedHostHash(connection: typeof CliSftp.Type): string {
  return Buffer.from(
    connection.hostKeyFingerprint.slice("SHA256:".length),
    "base64"
  ).toString("hex")
}

function sftpError(operation: string, cause: unknown) {
  const { code, detail, retryable } = sftpReason(cause)
  return commandError({
    cause,
    code,
    message: `SFTP ${operation} failed.`,
    retryable,
    ...(detail ? { detail } : {}),
  })
}

// Why SFTP failed, in the CLI's words: the SSH client's and the server's
// own messages can name hosts and paths, and are never shown. Retrying can
// help only when the connection was lost, or never made in time; a missing
// path or a refusal stays what it is.
function sftpReason(cause: unknown): {
  code: string
  detail: string | null
  retryable: boolean
} {
  const failed = (detail: string | null, retryable: boolean) => ({
    code: "sftp_failed",
    detail,
    retryable,
  })
  if (!Predicate.isObject(cause)) return failed(null, true)
  // An SFTP status, as the server answered a request.
  if ("code" in cause && typeof cause.code === "number") {
    switch (cause.code) {
      case STATUS_CODE.NO_SUCH_FILE:
        return {
          code: "not_found",
          detail: "Nothing is at that path on the server.",
          retryable: false,
        }
      case STATUS_CODE.PERMISSION_DENIED:
        return failed("The server refused access to that path.", false)
      case STATUS_CODE.NO_CONNECTION:
      case STATUS_CODE.CONNECTION_LOST:
        return failed("The SFTP connection was lost.", true)
      default:
        return failed("The server couldn't do it.", false)
    }
  }
  // Whatever else ends a transfer, as when the connection closes with
  // requests unanswered.
  return failed(null, true)
}
