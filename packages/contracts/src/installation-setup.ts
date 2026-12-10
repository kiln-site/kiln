import { Schema } from "effect"

/**
 * How a Kiln installation was set up. The Relay that installs Kiln in
 * platform mode records it in `installation.json`, reports it on its
 * telemetry, and passes it on to the Hearth it creates in the
 * `KILN_INSTALL_*` variables below, for Hearth's telemetry. Only enums and
 * booleans: nothing in it names or locates an installation.
 */

/**
 * `script` is kiln.site's installer, `compose` Kiln's `compose.yaml`, and
 * `other` a platform Relay started any other way, such as by hand.
 */
export const KILN_INSTALL_METHODS = ["script", "compose", "other"] as const
export type KilnInstallMethod = (typeof KILN_INSTALL_METHODS)[number]

/** What `KILN_PLATFORM_PROXY` puts in front of Hearth. */
export const KILN_INSTALL_PROXIES = ["none", "traefik", "coolify"] as const
export type KilnInstallProxy = (typeof KILN_INSTALL_PROXIES)[number]

/** The record's `install`, written once, when Kiln is installed or restored. */
export const KilnInstallSchema = Schema.Struct({
  method: Schema.Literals(KILN_INSTALL_METHODS),
  /** Installed by restoring a platform backup, on this machine or a new one. */
  restored: Schema.Boolean,
  /** The installer installed Docker for it. */
  dockerInstalled: Schema.Boolean,
})
export type KilnInstall = typeof KilnInstallSchema.Type

/**
 * The variables the installer and `compose.yaml` give the Relay, and the
 * Relay gives Hearth. Hearth is also given the proxy, and `unknown` for the
 * method of an installation made before Kiln recorded it.
 */
export const KILN_INSTALL_ENVIRONMENT = {
  method: "KILN_INSTALL_METHOD",
  dockerInstalled: "KILN_INSTALL_DOCKER_INSTALLED",
  proxy: "KILN_INSTALL_PROXY",
  restored: "KILN_INSTALL_RESTORED",
} as const

export interface KilnInstallReport {
  readonly method: KilnInstallMethod | "unknown"
  readonly proxy: KilnInstallProxy | null
  readonly restored: boolean | null
  readonly dockerInstalled: boolean | null
}

/** The installation's setup as it's reported: what isn't known is left out. */
export function kilnInstallReport(
  install: KilnInstall | null | undefined,
  proxy: KilnInstallProxy | null
): KilnInstallReport {
  return {
    method: install?.method ?? "unknown",
    proxy,
    restored: install?.restored ?? null,
    dockerInstalled: install?.dockerInstalled ?? null,
  }
}

/** `kiln.install.*` telemetry attributes. */
export function kilnInstallAttributes(
  report: KilnInstallReport
): Record<string, string | boolean> {
  return {
    "kiln.install.method": report.method,
    ...(report.proxy !== null && { "kiln.install.proxy": report.proxy }),
    ...(report.restored !== null && {
      "kiln.install.restored": report.restored,
    }),
    ...(report.dockerInstalled !== null && {
      "kiln.install.docker_installed": report.dockerInstalled,
    }),
  }
}

/** The `KILN_INSTALL_*` variables for Hearth. */
export function kilnInstallEnvironment(
  report: KilnInstallReport
): Record<string, string> {
  return {
    [KILN_INSTALL_ENVIRONMENT.method]: report.method,
    ...(report.proxy !== null && {
      [KILN_INSTALL_ENVIRONMENT.proxy]: report.proxy,
    }),
    ...(report.restored !== null && {
      [KILN_INSTALL_ENVIRONMENT.restored]: String(report.restored),
    }),
    ...(report.dockerInstalled !== null && {
      [KILN_INSTALL_ENVIRONMENT.dockerInstalled]: String(
        report.dockerInstalled
      ),
    }),
  }
}
