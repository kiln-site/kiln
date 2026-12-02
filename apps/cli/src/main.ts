#!/usr/bin/env bun

import * as NodeRuntime from "@effect/platform-node/NodeRuntime"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Cause, Effect, Exit, Layer } from "effect"
import { FetchHttpClient } from "effect/http"

import { runCli } from "./cli.js"
import { exitCodes } from "./errors.js"

// The CLI on this machine's terminal, files and network. SIGINT and SIGTERM
// interrupt the command, which closes its HTTP and SFTP work, and it exits
// 130. Otherwise it sets the exit code rather than exiting, so what it wrote
// to a pipe is flushed first.
runCli.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain({
    disableErrorReporting: true,
    teardown: (exit, onExit) => {
      // Standard input stays open after a command stops reading it part-way,
      // as when it refuses input too large to send, which would keep the
      // process from exiting.
      process.stdin.destroy()
      if (Exit.isSuccess(exit)) {
        process.exitCode = exit.value as number
        return
      }
      const interrupted = Cause.hasInterruptsOnly(exit.cause)
      process.exitCode = interrupted ? exitCodes.interrupted : exitCodes.failure
      if (interrupted) onExit(exitCodes.interrupted)
    },
  })
)
