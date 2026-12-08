import { createServerFn } from "@tanstack/react-start"

export const getPublicRuntimeConfig = createServerFn({ method: "GET" }).handler(
  async () => {
    const [
      { kilnGitRepository, kilnLegalUrls, kilnPublicUrl },
      { startedEnvironment },
      { otlpTarget },
      { Effect, Option },
    ] = await Promise.all([
      import("@/lib/environment"),
      import("@/lib/settings"),
      import("@workspace/telemetry"),
      import("effect"),
    ])
    const [{ telemetryDefaults }, { browserTraceSampleRatio }] =
      await Promise.all([
        import("@/effect/runtime"),
        import("@/server/browser-telemetry"),
      ])
    const traces = await Effect.runPromise(
      otlpTarget("traces", telemetryDefaults, startedEnvironment())
    )
    return {
      // Null when Hearth forwards no browser traces.
      browserTraceSampleRatio: Option.match(traces, {
        onNone: () => null,
        onSome: browserTraceSampleRatio,
      }),
      gitRepository: kilnGitRepository(),
      // The origin leaves out any credentials in KILN_URL.
      homeUrl: `${kilnPublicUrl().origin}/`,
      legalUrls: kilnLegalUrls(),
    }
  }
)
