import { execFile } from "node:child_process"
import { X509Certificate } from "node:crypto"
import { promisify } from "node:util"
import { isInstanceId, tunnelNameSchema } from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { commandError, usageError } from "../errors.js"
import { answer, answering, lines } from "../output.js"
import { instanceId } from "../params.js"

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
      return answer({ ...saved, tunnelId: id }, ({ pending }) =>
        lines([
          "https://" + hostname + " → HTTP port " + port,
          ...(pending
            ? ["DNS or HTTPS is pending. Check the gateways in Hearth."]
            : []),
          "Once per client device: kiln tunnel trust " + id,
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
    id: instanceId,
    pem: Flag.Boolean("pem").pipe(
      Flag.withDescription("Write just the public CA certificate to stdout")
    ),
  },
  asking(({ id, pem }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const result = yield* api.instances.tunnelCa({ params: { id } })
      const root = yield* Effect.try({
        try: () => {
          const cert = new X509Certificate(result.certificate)
          if (
            !cert.ca ||
            cert.subject !== "CN=Kiln tunnel " + id ||
            !cert.verify(cert.publicKey)
          )
            throw new Error("Unexpected CA")
          return {
            certificate: cert.toString(),
            fingerprint: cert.fingerprint256,
          }
        },
        catch: () =>
          commandError({
            code: "invalid_ca",
            message: "Hearth did not return the expected tunnel root.",
          }),
      })
      const file = "kiln-" + id + ".crt"
      const path = "/usr/local/share/ca-certificates/" + file
      return answer(root, ({ certificate, fingerprint }) =>
        pem
          ? certificate
          : lines([
              "Kiln tunnel " + id + " · SHA-256 " + fingerprint,
              "Verify the fingerprint with your administrator before granting system trust.",
              "kiln tunnel trust " + id + " --pem > " + file,
              ...(process.platform === "darwin"
                ? [
                    "sudo security add-trusted-cert -d -r trustRoot -p ssl -k /Library/Keychains/System.keychain " +
                      file,
                    "Remove with: sudo security remove-trusted-cert -d " + file,
                  ]
                : process.platform === "win32"
                  ? [
                      "certutil -user -addstore Root " + file,
                      "Remove with: certutil -user -delstore Root " +
                        new X509Certificate(certificate).fingerprint.replaceAll(
                          ":",
                          ""
                        ),
                    ]
                  : [
                      "On Debian or Ubuntu:",
                      "sudo install -m 644 " +
                        file +
                        " " +
                        path +
                        " && sudo update-ca-certificates",
                      "Remove with: sudo rm " +
                        path +
                        " && sudo update-ca-certificates --fresh",
                    ]),
              "For a single request: curl --cacert " + file + " https://<name>",
            ])
      )
    })
  )
).pipe(
  Command.withDescription(
    "Show the tunnel CA fingerprint and how to trust or remove it on this device"
  )
)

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
            hint: "Check Tailscale DNS, the gateway and kiln tunnel trust <id>. This check requires curl.",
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
