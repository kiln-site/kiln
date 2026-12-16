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
          "On each device, trust this Hearth once with kiln tunnel trust. For phones, use kiln tunnel trust " +
            id +
            " --links.",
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
      Flag.withDescription("Export this Hearth’s public HTTPS root."),
      Flag.withDefault(false)
    ),
    check: Flag.Boolean("check").pipe(
      Flag.withDescription(
        "Report trust without prompting. Exit 1 if the root is missing or denied."
      ),
      Flag.withDefault(false)
    ),
  },
  asking(({ id, pem, check, links }) =>
    Effect.gen(function* () {
      const target = Option.getOrUndefined(id)
      if (pem) {
        if (check || links)
          return yield* usageError("Choose --pem, --links or --check.")
        return answer(
          yield* tunnelPem(target),
          (root) => root.certificate + "\n"
        )
      }
      if (links && check) return yield* usageError("Choose --links or --check.")
      const { session } = yield* Hearth
      const hearth = new URL(session.url).origin + "/infra/tunnels"
      const root = yield* deviceTrust(
        target,
        !links && !check && (yield* interactiveTrust),
        links
      )
      const missing = root?.status === "missing"
      const denied = root?.status === "denied"
      const output: string[] = []
      if (!root) {
        output.push(
          "No Hearth root available. Check tunnel access and connect the first private HTTPS App."
        )
      } else {
        output.push(
          `Kiln Hearth ${root.id} · ${root.status} · SHA-256 ${root.fingerprint}`
        )
        if (links) {
          output.push(
            "Tunnel info  " + root.links.hearth,
            "Apple  " + root.links.apple,
            "Android  " + root.links.android,
            "Sign in on the phone and verify the fingerprint. Install only if you trust the operator to certify any HTTPS site.",
            "iPhone and iPad · Open in Safari, install in Settings, then enable full trust under General → About → Certificate Trust Settings.",
            "Android · Download the file, then choose Install a certificate → CA certificate in Settings."
          )
        } else if (!check) {
          output.push(
            "One setup per device covers all current and future tunnels on this Hearth. Each tailnet still needs its own access.",
            `For phones, run kiln tunnel trust${target ? " " + target : ""} --links.`
          )
        }
        if (denied)
          output.push(
            "Review this root in Keychain Access. Kiln leaves explicit denials unchanged."
          )
        if (missing)
          output.push(
            "Run kiln tunnel trust in a terminal to review the Hearth root."
          )
      }
      if (links) output.push("Device setup  " + hearth)
      return answer(
        { root, hearth },
        () => lines(output),
        check && (missing || denied)
          ? commandError({
              code: "missing_trust",
              message: "The Hearth root is missing or denied.",
            })
          : undefined
      )
    })
  )
).pipe(
  Command.withDescription(
    "Trust this Hearth once per device across all its tunnels. An optional tunnel ID selects the download link. Use --links for phones. JSON and non-interactive runs never install certificates."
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
      return "Check the hostname and certificate. Run kiln tunnel trust to check this device’s Hearth root."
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
    "Connect an App over private HTTPS and trust this Hearth’s CA"
  ),
  Command.withSubcommands([connect, trust, check])
)
