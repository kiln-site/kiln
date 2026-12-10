import { stat } from "node:fs/promises"
import { basename, posix } from "node:path"

import type { CliSftp } from "@workspace/contracts"
import { Effect, Predicate } from "effect"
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
      catch: (cause) => sftpError("inspect download", cause),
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

// Why an SFTP connection failed before signing in, naming where it tried.
function connectionError(
  connection: typeof CliSftp.Type,
  cause: unknown,
  hostKeyRejected: boolean
) {
  const { host, port } = connection
  const where = `${host.includes(":") ? `[${host}]` : host}:${port}`
  if (hostKeyRejected) {
    return commandError({
      cause,
      code: "sftp_host_key_mismatch",
      message: `The SFTP server at ${where} didn't present the host key Hearth gave for the Relay, so the CLI didn't sign in.`,
      hint: "Check that the address is the Relay's, and try again once the Relay has reconnected to Hearth.",
    })
  }
  const level = Predicate.hasProperty(cause, "level") ? cause.level : null
  if (level === "client-authentication") {
    return commandError({
      cause,
      code: "sftp_authentication_failed",
      exitCode: exitCodes.unauthenticated,
      message: `The Relay's SFTP at ${where} refused this profile's credential.`,
      hint: "Sign in again with `kiln login`.",
    })
  }
  if (
    level === "client-socket" ||
    level === "client-dns" ||
    level === "client-timeout"
  ) {
    const code = systemCode(cause)
    return commandError({
      cause,
      code: "sftp_unreachable",
      exitCode: exitCodes.network,
      message: `The Relay's SFTP at ${where} can't be reached from this network.`,
      retryable: true,
      ...(code ? { detail: code } : {}),
      hint: `Check that the Relay publishes port ${port}/tcp and this network can reach it; from behind the Relay's own router, use its LAN address. Set KILN_RELAY_HOST on the Relay if it advertises an address this network can't reach.`,
    })
  }
  return commandError({
    cause,
    code: "sftp_failed",
    message: `The SFTP connection to ${where} couldn't be set up securely.`,
  })
}

function withSftp<TResult>(
  session: KilnSession,
  connection: typeof CliSftp.Type,
  use: (
    sftp: SFTPWrapper
  ) => Effect.Effect<TResult, ReturnType<typeof sftpError>>
) {
  return Effect.acquireUseRelease(
    Effect.interruptible(connectEffect(session, connection)),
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
  return Effect.callback<Client, ReturnType<typeof sftpError>>((resume) => {
    const client = new Client()
    let settled = false
    let hostKeyRejected = false
    const ready = () => {
      if (settled) return
      settled = true
      removePendingListeners()
      client.on("error", ignoreError)
      resume(Effect.succeed(client))
    }
    const fail = (cause: Error) => {
      if (settled) return
      settled = true
      removePendingListeners()
      client.on("error", ignoreError)
      client.destroy()
      resume(Effect.fail(connectionError(connection, cause, hostKeyRejected)))
    }
    // A server that hangs up before signing in raises no error, and stops
    // ssh2's own timeout.
    const closed = () =>
      fail(
        Object.assign(new Error("The SFTP server closed the connection."), {
          level: "client-socket",
        })
      )
    const ignoreError = () => undefined
    const removePendingListeners = () => {
      client.off("error", fail)
      client.off("close", closed)
      client.off("ready", ready)
    }
    client.once("error", fail)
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
