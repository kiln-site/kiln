/**
 * How much of its output each container keeps on the Relay's disk.
 *
 * Docker's default driver, `json-file`, keeps everything a container ever
 * printed, so one noisy container can fill the host. Every container the
 * Relay creates is bounded as it's created, by the installation's
 * KILN_CONTAINER_LOG_LIMIT, unless whoever defined it said how to keep its
 * logs. Docker fixes a container's log settings then, so a new limit reaches
 * a running one the next time it's created.
 *
 * Only drivers that keep logs in files of their own are bounded: `journald`
 * has the host's own limit, and the others send logs elsewhere.
 *
 * `DockerEngine.createContainer` applies this to every container; a Compose
 * App's, which Compose creates, get it in their project (apps.ts).
 */
import {
  containerLogLimitBytes,
  DEFAULT_CONTAINER_LOG_LIMIT,
} from "@workspace/contracts"
import { Predicate } from "effect"

/**
 * Marks a container whose limit is Kiln's, so recreating it from what Docker
 * says of it takes today's limit rather than the one it was made with.
 */
const LOG_LIMIT_LABEL = "kiln.log-limit"

// Rotating drops the oldest file whole, so with five a container always
// keeps at least four fifths of its limit.
const LOG_FILES = 5

let limit = DEFAULT_CONTAINER_LOG_LIMIT

/** Sets the limit for every container created from now on. */
export function useContainerLogLimit(value: string): void {
  limit = value
}

/** What it's set to, for the update helper, which has no settings of its own. */
export function currentContainerLogLimit(): string {
  return limit
}

export interface ContainerLogOptions {
  readonly driver: string
  readonly options: Readonly<Record<string, string>>
}

/** The limit under a daemon's logging driver, or null to leave it alone. */
export function containerLogOptions(
  driver: string | undefined
): ContainerLogOptions | null {
  const bytes = containerLogLimitBytes(limit)
  if (bytes === null || (driver !== "json-file" && driver !== "local")) {
    return null
  }
  return {
    driver,
    options: {
      "max-file": String(LOG_FILES),
      "max-size": String(Math.floor(bytes / LOG_FILES)),
    },
  }
}

/** Bounds a `POST /containers/create` body that doesn't say itself. */
export function withLogLimit(body: unknown, driver: string | undefined) {
  if (!Predicate.isObject(body)) return body
  const host = Predicate.isObject(body.HostConfig) ? body.HostConfig : {}
  const labels = Predicate.isObject(body.Labels) ? body.Labels : {}
  const kept = Predicate.isObject(host.LogConfig) ? host.LogConfig : null
  const limitedByKiln = Object.hasOwn(labels, LOG_LIMIT_LABEL)
  // What Docker says of a container left to its defaults: the driver it got,
  // with no options.
  const unset =
    kept === null ||
    kept.Type === "" ||
    (kept.Type === driver &&
      Object.keys(Predicate.isObject(kept.Config) ? kept.Config : {}).length ===
        0)
  const bounded = containerLogOptions(driver)
  if (!limitedByKiln && (!unset || !bounded)) return body
  const { [LOG_LIMIT_LABEL]: _limit, ...otherLabels } = labels
  const { LogConfig: _config, ...otherHost } = host
  return {
    ...body,
    HostConfig: {
      ...otherHost,
      ...(bounded && {
        LogConfig: { Config: bounded.options, Type: bounded.driver },
      }),
    },
    Labels: { ...otherLabels, ...(bounded && { [LOG_LIMIT_LABEL]: limit }) },
  }
}
