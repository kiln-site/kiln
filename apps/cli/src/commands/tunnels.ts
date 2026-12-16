import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { isInstanceId, tunnelNameSchema } from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, usageError } from "../errors.js"
import { answer, answering, lines } from "../output.js"
import { instanceId } from "../params.js"
import {
  deviceTrust,
  interactiveTrust,
  offerTrust,
  tunnelPem,
} from "../tunnel-trust.js"

const connect = Command.make(
  "connect",
  {
    id: instanceId,
    appId: Argument.String("app-id").pipe(
      Argument.withDescription("The App’s 12-character ID"),
      Argument.filter(
        (value: string) => isInstanceId(value),
        () => "the App's 12-character ID"
      )
    ),
    https: Flag.String("https").pipe(
      Flag.withDescription("Private hostname such as myapp.kiln")
    ),
    port: Flag.Int("port").pipe(
      Flag.withDescription("HTTP port inside the container"),
      Flag.filter(
        (n) => n > 0 && n <= 65535,
        () => "the internal HTTP port (1–65535)"
      )
    ),
    service: Flag.String("service").pipe(
      Flag.withDescription("Compose service to reach"),
      Flag.optional
    ),
  },
  asking(({ id, appId, https, port, service }) =>
    Effect.gen(function* () {
      const hostname = yield* privateName(https)
      const { api } = yield* Hearth
      const saved = yield* api.instances
        .tunnelHttps({
          params: { id },
          payload: {
            appId,
            hostname,
            port,
            ...Option.match(service, {
              onNone: () => ({}),
              onSome: (service) => ({ service }),
            }),
          },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      yield* offerTrust(id)
      return answer({ ...saved, tunnelId: id }, ({ pending }) =>
        lines([
          "https://" + hostname + " → HTTP port " + port,
          ...(pending
            ? ["DNS or HTTPS is pending. Check the gateways in Hearth."]
            : []),
          "On each client device, run kiln tunnel trust " + id,
          "Verify: kiln tunnel check " + hostname,
        ])
      )
    })
  )
).pipe(
  Command.withDescription(
    "Connect an App to a tunnel over HTTPS only. Use kiln tunnels list for the tunnel ID. For Compose, name --service."
  )
)

const privateName = (input: string) => {
  const parsed = tunnelNameSchema.safeParse(input)
  return parsed.success && parsed.data.includes(".")
    ? Effect.succeed(parsed.data)
    : Effect.fail(usageError("Enter a private hostname such as myapp.kiln."))
}

const trust = Command.make(
  "trust",
  {
    id: instanceId.pipe(Argument.optional),
    links: Flag.Boolean("links").pipe(
      Flag.withDescription(
        "Show Hearth and mobile downloads without accessing this device’s certificate store."
      ),
      Flag.withDefault(false)
    ),
    pem: Flag.Boolean("pem").pipe(
      Flag.withDescription(
        "Export one tunnel’s public CA certificate. Requires its ID."
      ),
      Flag.withDefault(false)
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Report trust without prompting. Exit 1 for missing or denied roots."
      ),
      Flag.withDefault(false)
    ),
  },
  asking(({ id, pem, check, links }) =>
    Effect.gen(function* () {
      const target = Option.getOrUndefined(id)
      if (pem) {
        if (!target || check || links)
          return yield* usageError(
            "Use kiln tunnel trust <id> --pem to export one root."
          )
        return answer(
          yield* tunnelPem(target),
          (root) => root.certificate + "\n"
        )
      }
      if (links && check) return yield* usageError("Choose --links or --check.")
      const { session } = yield* Hearth
      const hearth = new URL(session.url).origin + "/infra/tunnels"
      const tunnels = yield* deviceTrust(
        target,
        !links && !check && (yield* interactiveTrust),
        links
      )
      const missing = tunnels.some((t) => t.status === "missing")
      const denied = tunnels.some((t) => t.status === "denied")
      return answer(
        { tunnels, hearth },
        ({ tunnels }) =>
          lines([
            ...tunnels.flatMap((t) => [
              t.id +
                " · " +
                t.domains.join(", ") +
                " · " +
                t.status +
                " · SHA-256 " +
                t.fingerprint,
              ...(links
                ? [
                    "  Hearth  " + t.links.hearth,
                    "  Apple   " + t.links.apple,
                    "  Android " + t.links.android,
                  ]
                : []),
            ]),
            ...(links ? ["All tunnels in Hearth  " + hearth] : []),
            ...(!links && !check && tunnels.length
              ? [
                  `For iPhone, iPad or Android setup, run kiln tunnel trust${target ? " " + target : ""} --links.`,
                ]
              : []),
            ...(links && tunnels.length
              ? [
                  "On a phone, sign in to Hearth first and compare the fingerprint.",
                  "iPhone and iPad · Install the profile in Safari and Settings, then enable full trust in Settings → General → About → Certificate Trust Settings.",
                  "Android · Download the file, then choose Install a certificate → CA certificate in Settings.",
                ]
              : []),
            ...(tunnels.length === 0
              ? ["No tunnels have private HTTPS enabled."]
              : []),
            ...(denied
              ? ["Review roots marked denied in Keychain Access."]
              : []),
            ...(missing
              ? [
                  "Run kiln tunnel trust in a terminal to approve missing roots.",
                ]
              : []),
          ]),
        check && (missing || denied)
          ? commandError({
              code: "missing_trust",
              message: "Some tunnel roots are missing or denied.",
            })
          : undefined
      )
    })
  )
).pipe(
  Command.withDescription(
    "Check one or all HTTPS tunnels and offer to trust missing roots on this device. For phones, use --links. JSON and non-interactive runs never install roots."
  )
)

function checkHint(cause: unknown) {
  const code =
    cause instanceof Error && "code" in cause ? cause.code : undefined
  switch (code) {
    case 6:
      return "Check the private hostname and that this device uses Tailscale DNS."
    case 7:
    case 28:
      return "Check the gateway and whether this device accepts Tailscale subnet routes."
    case 60:
      return "Check the hostname and certificate. Run kiln tunnel trust to check this device’s roots."
    default:
      return "Check Tailscale DNS and routing. This check requires curl."
  }
}

const check = Command.make(
  "check",
  { name: Argument.String("hostname") },
  answering(({ name }) =>
    Effect.gen(function* () {
      const hostname = yield* privateName(name)
      const url = "https://" + hostname
      const { stdout } = yield* Effect.tryPromise({
        try: () =>
          promisify(execFile)("curl", [
            "--disable",
            "--noproxy",
            "*",
            "--silent",
            "--show-error",
            "--max-time",
            "15",
            "--output",
            process.platform === "win32" ? "NUL" : "/dev/null",
            "--write-out",
            "%{http_code}",
            url,
          ]),
        catch: (cause) =>
          commandError({
            code: "https_check_failed",
            message: "Could not verify " + url,
            detail: cause instanceof Error ? cause.message : undefined,
            hint: checkHint(cause),
          }),
      })
      const status = Number(stdout)
      return answer(
        { url, status },
        () => url + " · TLS verified · HTTP " + status + "\n",
        status >= 500
          ? commandError({
              code: "upstream_failed",
              message: "Check the App's service and HTTP port.",
            })
          : undefined
      )
    })
  )
).pipe(
  Command.withDescription(
    "Verify private DNS, trusted HTTPS and the HTTP response from this device"
  )
)

export const tunnel = Command.make("tunnel").pipe(
  Command.withDescription(
    "Connect an App over private HTTPS and trust its tunnel CA"
  ),
  Command.withSubcommands([connect, trust, check])
)
