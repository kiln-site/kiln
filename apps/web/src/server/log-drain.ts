import { createServerFn } from "@tanstack/react-start"
import { logDrainWriteSchema } from "@workspace/contracts/log-drain"

import type {
  LogDrainAppChoice,
  LogDrainRelay,
  LogDrainSent,
  LogDrainState,
} from "@/server/log-drain.server"

// Where the installation's logs are kept, for its platform administrators;
// see `log-drain.server.ts`.

export type { LogDrainAppChoice, LogDrainRelay, LogDrainSent, LogDrainState }

export const getLogDrain = createServerFn({ method: "GET" }).handler(
  async (): Promise<LogDrainState> => {
    const { logDrainState } = await import("@/server/log-drain.server")
    return logDrainState()
  }
)

export const getLogDrainRelays = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<LogDrainRelay>> => {
    const { logDrainRelays } = await import("@/server/log-drain.server")
    return logDrainRelays()
  }
)

export const getLogDrainApps = createServerFn({ method: "GET" }).handler(
  async (): Promise<Array<LogDrainAppChoice>> => {
    const { logDrainApps } = await import("@/server/log-drain.server")
    return logDrainApps()
  }
)

export const saveLogDrain = createServerFn({ method: "POST" })
  .validator(logDrainWriteSchema)
  .handler(async ({ data }): Promise<LogDrainSent> => {
    const { saveLogDrain: save } = await import("@/server/log-drain.server")
    return save(data)
  })

export const removeLogDrain = createServerFn({ method: "POST" }).handler(
  async (): Promise<LogDrainSent> => {
    const { removeLogDrain: remove } = await import("@/server/log-drain.server")
    return remove()
  }
)
