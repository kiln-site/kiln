import { z } from "zod"

/**
 * How an App's container is checked, in place of any check its image or
 * its Compose file has. Docker runs every check inside the container, so
 * one answer decides when a rolling deployment may switch to it, when a
 * service depending on it starts, and whether it is healthy from then on.
 */

export const HEALTH_CHECK_COMMAND_MAX_LENGTH = 2_048

/** What a check that says nothing more runs with, in seconds. */
export const healthCheckDefaults = {
  intervalSeconds: 30,
  retries: 3,
  // As long as a deployment waits for it, so a slow first start gets all
  // of that before a failure counts.
  startPeriodSeconds: 600,
  timeoutSeconds: 10,
} as const

const timing = {
  /** Between checks once it has passed; it is checked sooner as it starts. */
  intervalSeconds: z.number().int().min(5).max(3_600).optional(),
  /** How many failures in a row make it unhealthy. */
  retries: z.number().int().min(1).max(20).optional(),
  /** How long failures don't count while it starts. */
  startPeriodSeconds: z.number().int().min(0).max(3_600).optional(),
  timeoutSeconds: z.number().int().min(1).max(300).optional(),
}

// What a URL's path and query are written in. A quote, a space or a
// control character is percent-encoded there, so none reaches a shell.
const healthCheckPathSchema = z
  .string()
  .max(1_024)
  .regex(
    /^\/[\w\-.~!$&()*+,;=:@%/?]*$/u,
    "Start it with a slash, like /health, and percent-encode spaces and quotes"
  )

export const healthCheckSchema = z.union([
  // Run in the container with its shell; it succeeds while the App is well.
  z.strictObject({
    command: z.string().min(1).max(HEALTH_CHECK_COMMAND_MAX_LENGTH),
    ...timing,
  }),
  // A request to the App from inside its container, which any answer under
  // 400 passes.
  z.strictObject({
    http: healthCheckPathSchema,
    port: z.number().int().min(1).max(65_535),
    ...timing,
  }),
])

export type HealthCheck = z.infer<typeof healthCheckSchema>

/** Printed by an HTTP check whose container has nothing to ask with. */
export const HEALTH_CHECK_NO_CLIENT = "kiln: no curl or wget in this container"

/** The shell command a check runs in its container. */
export function healthCheckCommand(check: HealthCheck): string {
  if ("command" in check) return check.command
  const { timeoutSeconds = healthCheckDefaults.timeoutSeconds } = check
  // By address: `localhost` is the IPv6 one first in some images, where
  // most Apps don't listen.
  const url = `'http://127.0.0.1:${check.port}${check.http}'`
  return [
    `if command -v curl >/dev/null 2>&1; then curl -fsS -o /dev/null -m ${timeoutSeconds} ${url}`,
    `elif command -v wget >/dev/null 2>&1; then wget -q -T ${timeoutSeconds} -O /dev/null ${url}`,
    `else echo '${HEALTH_CHECK_NO_CLIENT}' >&2; exit 1`,
    "fi",
  ].join("; ")
}

/** What it checks, as people read it: its command, or `GET :3000/health`. */
export function describeHealthCheck(check: HealthCheck): string {
  return "command" in check ? check.command : `GET :${check.port}${check.http}`
}

const DESCRIBED_HTTP = /^GET :(\d{1,5})(\/\S*)$/u

/** A check as someone writes it: `GET :3000/health`, or else a command. */
export function writtenHealthCheck(text: string): unknown {
  const [, port, http] = DESCRIBED_HTTP.exec(text.trim()) ?? []
  return port && http ? { http, port: Number(port) } : { command: text.trim() }
}

/** Whether two checks do the same, one left out being none. */
export function sameHealthCheck(
  left: HealthCheck | undefined,
  right: HealthCheck | undefined
): boolean {
  if (!left || !right) return left === right
  return (
    healthCheckCommand(left) === healthCheckCommand(right) &&
    "command" in left === "command" in right &&
    (
      Object.keys(healthCheckDefaults) as Array<
        keyof typeof healthCheckDefaults
      >
    ).every(
      (key) =>
        (left[key] ?? healthCheckDefaults[key]) ===
        (right[key] ?? healthCheckDefaults[key])
    )
  )
}
