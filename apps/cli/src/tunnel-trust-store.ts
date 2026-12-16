import { homedir } from "node:os"
import { join } from "node:path"
import { Context, Effect, FileSystem } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

import { windowsPowerShellExecutable } from "./credential-store.js"
import { commandError } from "./errors.js"

export interface TunnelRoot {
  readonly certificate: string
  readonly fingerprint: string
  readonly id: string
  readonly domains: readonly string[]
}

const failed = () =>
  commandError({
    code: "trust_store_error",
    message:
      "Could not access the device certificate store. Check permissions and run `kiln tunnel trust` again.",
  })

// Read effective trust settings, not just the presence of a certificate.
// A cert imported into a Mac keychain can still be untrusted or denied.
const macTrust = `
ObjC.import("Foundation")
ObjC.import("Security")
function run([file]) {
  const cert = $.SecCertificateCreateWithData(null, $.NSData.dataWithContentsOfFile(file))
  for (const domain of [0, 1]) {
    const settings = Ref()
    const status = Number($.SecTrustSettingsCopyTrustSettings(cert, domain, settings))
    if (status === -25300 || status === -25263) continue
    if (status !== 0) throw Error("Keychain error " + status)
    const rules = ObjC.deepUnwrap(ObjC.castRefToObject(settings[0]))
    if (rules.some(r => r.kSecTrustSettingsResult === 3)) return "denied"
    if (!rules.length || rules.some(r =>
      (r.kSecTrustSettingsResult === undefined || r.kSecTrustSettingsResult === 1) &&
      !r.kSecTrustSettingsApplication && !r.kSecTrustSettingsPolicyString &&
      (!r.kSecTrustSettingsPolicy || r.kSecTrustSettingsPolicyName === "sslServer")
    )) return "trusted"
  }
  return "missing"
}`

const run = Effect.fnUntraced(function* (executable: string, args: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const code = yield* spawner.exitCode(
    ChildProcess.make(executable, args, { stdin: "inherit", stderr: "inherit" })
  )
  if (code !== 0) return yield* failed()
})

const deviceStore = (root: TunnelRoot) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const directory = yield* fs.makeTempDirectoryScoped({
      prefix: "kiln-trust-",
    })
    const file = join(directory, "root.crt")
    const base64 = root.certificate.replace(/-----[^-]+-----|\s/gu, "")
    const der = Buffer.from(base64, "base64")
    yield* fs.writeFile(
      file,
      process.platform === "linux" ? Buffer.from(root.certificate + "\n") : der,
      { mode: 0o600 }
    )
    if (process.platform === "darwin") {
      const security = "/usr/bin/security"
      return {
        scope: "for TLS in your macOS login keychain",
        status: Effect.gen(function* () {
          const status = (yield* spawner.string(
            ChildProcess.make("/usr/bin/osascript", [
              "-l",
              "JavaScript",
              "-e",
              macTrust,
              file,
            ])
          )).trim()
          if (status === "missing" || status === "denied") return status
          if (status !== "trusted") return yield* failed()
          const certs = yield* spawner.string(
            ChildProcess.make(security, [
              "find-certificate",
              "-a",
              "-Z",
              "-c",
              "Kiln tunnel " + root.id,
            ])
          )
          return certs.includes(root.fingerprint.replaceAll(":", ""))
            ? ("trusted" as const)
            : ("missing" as const)
        }),
        install: run(security, [
          "add-trusted-cert",
          "-r",
          "trustRoot",
          "-p",
          "ssl",
          "-k",
          join(homedir(), "Library/Keychains/login.keychain-db"),
          file,
        ]),
      }
    }
    if (process.platform === "win32") {
      // Compare the full DER in both Windows stores. Only write to CurrentUser.
      const powershell = windowsPowerShellExecutable()
      const query = `$ErrorActionPreference = 'Stop'; $roots = Get-ChildItem Cert:\\CurrentUser\\Root,Cert:\\LocalMachine\\Root; if ($roots | Where-Object { [Convert]::ToBase64String($_.RawData) -ceq '${base64}' }) { 'trusted' } else { 'missing' }`
      return {
        scope: "for your Windows account",
        status: Effect.gen(function* () {
          const status = (yield* spawner.string(
            ChildProcess.make(powershell, [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              query,
            ])
          )).trim()
          if (status !== "missing" && status !== "trusted")
            return yield* failed()
          return status
        }),
        install: run(
          join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "certutil.exe"
          ),
          ["-user", "-addstore", "Root", file]
        ),
      }
    }
    const update = "/usr/sbin/update-ca-certificates"
    if (process.platform !== "linux" || !(yield* fs.exists(update))) {
      return yield* commandError({
        code: "unsupported_trust_store",
        message:
          "Automatic trust supports macOS, Windows and Debian-style certificate stores.",
        hint: `Run kiln tunnel trust ${root.id} --pem to export the public root.`,
      })
    }
    const path =
      "/usr/local/share/ca-certificates/kiln-" +
      root.id +
      "-" +
      root.fingerprint.replaceAll(":", "") +
      ".crt"
    const privileged = (cmd: string, ...args: string[]) =>
      process.getuid?.() === 0
        ? run(cmd, args)
        : run("/usr/bin/sudo", [cmd, ...args])
    return {
      scope: "for all users on this Linux device",
      status: fs
        .readFileString("/etc/ssl/certs/ca-certificates.crt")
        .pipe(
          Effect.map((bundle) =>
            bundle.replaceAll("\r", "").includes(root.certificate.trim())
              ? ("trusted" as const)
              : ("missing" as const)
          )
        ),
      install: privileged("/usr/bin/install", "-m", "644", file, path).pipe(
        Effect.andThen(privileged(update))
      ),
    }
  })

export const TunnelTrustStore = Context.Reference("kiln-cli/TunnelTrustStore", {
  defaultValue: () => deviceStore,
})
