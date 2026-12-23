import { createServerFn } from "@tanstack/react-start"

import type {
  KilnWatcher,
  KilnWatchState,
  KilnWatchTested,
} from "@/server/kiln-watch.server"

// The Relays that watch Kiln, for its platform administrators; see
// `kiln-watch.server.ts`.

export type { KilnWatcher, KilnWatchState, KilnWatchTested }

export const getKilnWatch = createServerFn({ method: "GET" }).handler(
  async (): Promise<KilnWatchState> => {
    const { kilnWatchState } = await import("@/server/kiln-watch.server")
    return kilnWatchState()
  }
)

export const testKilnWatch = createServerFn({ method: "POST" }).handler(
  async (): Promise<KilnWatchTested> => {
    const { testKilnWatch: test } = await import("@/server/kiln-watch.server")
    return test()
  }
)
