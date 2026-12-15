import * as Telemetry from "@workspace/telemetry"
import { Effect, ManagedRuntime, Metric, Schema } from "effect"

/**
 * Anonymous install stats: what `install.sh` reports while it runs, and how
 * often `/install` is downloaded. Only fixed enums, counts, a version, and
 * random IDs come in; nothing about the request itself (its address,
 * headers, or User-Agent) is kept. Exported over OTLP like Hearth's
 * telemetry (packages/telemetry), configured by the deployment's OTEL_*
 * variables: nothing leaves without `OTEL_EXPORTER_OTLP_ENDPOINT`.
 */

// The installer's steps, named after the lines it shows (install.sh's
// `telemetry_step_for`). `preflight` is before the first step,
// `port-check` while it checks the ports a Relay or Kiln needs are free, and
// `setup` after the last, reading Hearth's setup link.
const InstallStep = Schema.Literals([
  "preflight",
  "docker-install",
  "docker-start",
  "docker-check",
  "port-check",
  "download",
  "relay-refresh",
  "relay-switch",
  "relay-start",
  "https",
  "join-reach",
  "join-confirm",
  "restore",
  "hearth-settings",
  "database",
  "hearth",
  "setup",
  "cli-find",
  "cli-download",
  "cli-install",
  "skill-install",
  "other",
])

// What the person running it chose, and what the installer had to do.
const InstallOption = Schema.Literals([
  "join",
  "skill",
  "restore",
  "rerun",
  "nightly",
  "custom-image",
  "namespace",
  "no-host-files",
  "yes",
  "docker-installed",
  "docker-started",
  "https-pending",
  "proxy-traefik",
  "proxy-coolify",
  "proxy-none",
  "proxy-hearth",
])

const InstallEvent = Schema.Struct({
  event: Schema.Literals(["started", "step", "failed", "finished", "aborted"]),
  step: Schema.optionalKey(InstallStep),
  // Random per run, so one run's events can be put in order.
  run: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u)),
  // Only an ID Kiln generated (Hearth's `randomUUID()`): one an operator set
  // with KILN_INSTALLATION_ID may name a host or a customer.
  installationId: Schema.optionalKey(Schema.String.check(Schema.isUUID(4))),
  // The commit kiln.site served the script from, or `dev`.
  version: Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{12}|dev)$/u)),
  mode: Schema.Literals(["platform", "node", "cli", "skill"]),
  os: Schema.Literals(["linux", "darwin", "other"]),
  arch: Schema.Literals(["x64", "arm64", "arm", "other"]),
  options: Schema.Array(InstallOption).check(
    Schema.isMaxLength(16),
    Schema.isUnique()
  ),
  durationMs: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: 7 * 24 * 60 * 60 * 1000 })
  ),
}).check(
  Schema.makeFilter((event) =>
    event.event === "step" && event.step === undefined
      ? "A step event names its step"
      : undefined
  )
)

const decodeInstallEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(InstallEvent),
  // A field the installer doesn't send is refused, not dropped quietly.
  { onExcessProperty: "error" }
)

/** The largest body accepted; an event is about 400 bytes. */
const maxBodyBytes = 2048

// Events one process records a minute before it answers 429. Far above what
// real installs send, so it only bounds what a flood costs the backend.
const eventsPerMinute = 6000

const installEvents = Metric.counter("marketing.install.events", {
  description: "Events the installer reported, by event, step, and proxy",
  attributes: { unit: "{event}" },
  incremental: true,
})

const installDownloads = Metric.counter("marketing.install.downloads", {
  description: "Downloads of /install, by the kind of client",
  attributes: { unit: "{download}" },
  incremental: true,
})

declare global {
  var kilnMarketingTelemetry:
    | ManagedRuntime.ManagedRuntime<never, never>
    | undefined
}

const sourceCommit = import.meta.env.VITE_KILN_SOURCE_SHA

// One per process, kept across dev reloads so exporters aren't started twice.
// Metrics export with the rest here: counting is what this site sends.
const runtime = (globalThis.kilnMarketingTelemetry ??= ManagedRuntime.make(
  Telemetry.layer(
    {
      serviceName: "marketing",
      // kiln.site's deployed builds know their commit; a local one doesn't.
      releaseBuild: Boolean(sourceCommit),
      attributes: sourceCommit
        ? { "vcs.ref.head.revision": sourceCommit }
        : undefined,
    },
    { OTEL_METRICS_EXPORTER: "otlp" }
  )
))

const noContent = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } })

let windowStart = 0
let windowEvents = 0

// A fixed one-minute window for the whole process, not per client: nothing
// about a client is kept to tell them apart.
function admitted(now: number): boolean {
  if (now - windowStart >= 60_000) {
    windowStart = now
    windowEvents = 0
  }
  windowEvents++
  return windowEvents <= eventsPerMinute
}

// The body as text, or null past the limit, read no further than that.
const cappedBody = (request: Request) =>
  Effect.tryPromise({
    try: async () => {
      if (!request.body) return ""
      if (Number(request.headers.get("content-length")) > maxBodyBytes) {
        await request.body.cancel()
        return null
      }
      const reader = request.body.getReader()
      const chunks: Array<Uint8Array> = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maxBodyBytes) {
          await reader.cancel()
          return null
        }
        chunks.push(value)
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.concat(chunks)
      )
    },
    catch: () => "unreadable" as const,
  })

const recordInstallEvent = (event: typeof InstallEvent.Type) => {
  const proxy =
    event.options.find((option) => option.startsWith("proxy-"))?.slice(6) ??
    "default"
  return Effect.all(
    [
      Metric.update(
        Metric.withAttributes(installEvents, {
          event: event.event,
          step: event.step ?? "none",
          mode: event.mode,
          os: event.os,
          arch: event.arch,
          // Not the other options: together they'd make thousands of
          // series. Each event's log has them.
          proxy,
        }),
        1
      ),
      // Built from the decoded event field by field, so nothing else in the
      // body can reach it.
      Effect.logInfo("Installer event").pipe(
        Effect.annotateLogs({
          "kiln.install.event": event.event,
          "kiln.install.step": event.step ?? null,
          "kiln.install.run": event.run,
          "kiln.install.version": event.version,
          "kiln.install.mode": event.mode,
          "kiln.install.os": event.os,
          "kiln.install.arch": event.arch,
          "kiln.install.options": event.options.join(","),
          "kiln.install.duration_ms": event.durationMs,
          ...(event.installationId
            ? { "kiln.installation_id": event.installationId }
            : {}),
        })
      ),
    ],
    { discard: true }
  )
}

/**
 * `POST /api/telemetry/install`: one installer event. Answers 204 once it's
 * valid, without waiting for it to be recorded, and never repeats the body.
 */
export function answerInstallEvent(request: Request): Promise<Response> {
  return runtime.runPromise(
    Effect.gen(function* () {
      if (!admitted(Date.now())) {
        yield* Effect.promise(async () => request.body?.cancel())
        return noContent(429)
      }
      const body = yield* cappedBody(request)
      if (body === null) return noContent(413)
      const event = yield* decodeInstallEvent(body)
      runtime.runFork(recordInstallEvent(event))
      return noContent(204)
    }).pipe(Effect.catch(() => Effect.succeed(noContent(400))))
  )
}

/** Which kind of client downloaded `/install`, from its User-Agent alone. */
function clientKind(userAgent: string | null): string {
  const agent = userAgent?.toLowerCase() ?? ""
  if (agent.startsWith("curl/")) return "curl"
  if (agent.startsWith("wget/")) return "wget"
  if (agent.startsWith("mozilla/")) return "browser"
  return "other"
}

/** Counts one download of `/install`. The User-Agent itself isn't kept. */
export function recordInstallDownload(request: Request): void {
  runtime.runFork(
    Metric.update(
      Metric.withAttributes(installDownloads, {
        client: clientKind(request.headers.get("user-agent")),
      }),
      1
    )
  )
}
