/**
 * Registry credentials for pulls and builds, from two places:
 *
 * - The logins an App uses, which Hearth sends with each of its deployments
 *   and image checks, and which count for that one request only.
 * - For any registry those don't name, and for everything that isn't an App,
 *   the Relay's own Docker config: `$DOCKER_CONFIG/config.json`, or
 *   `~/.docker/config.json`, the file `docker login` writes.
 *
 * A pull or a digest lookup takes them in a header. Compose and buildx only
 * read a config file, so a deployment that runs them gets a private one of
 * its own (`withRegistryLogins`): one shared file would give an App whatever
 * login another App's deployment put there meanwhile.
 *
 * Only `auths` entries are read. Credential helpers (`credsStore`,
 * `credHelpers`) are programs the Relay image doesn't ship.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

import { Config, Effect, Predicate, Result } from "effect"

import { registryHost, type RegistryLogin } from "@workspace/contracts"
import {
  environmentSettings,
  readSetting,
  text,
} from "@workspace/contracts/settings"

import { DOCKER_HUB, type ImageReference } from "./docker-reference.js"

// The key `docker login` saves Docker Hub credentials under.
const DOCKER_HUB_SERVER = "https://index.docker.io/v1/"

interface AuthConfig {
  readonly identitytoken?: string
  readonly password?: string
  readonly serveraddress: string
  readonly username?: string
}

/**
 * The `X-Registry-Auth` header for pulling `reference`, or undefined for an
 * anonymous pull: no login for its registry among `logins`, and none in the
 * Relay's config, or one that can't be read.
 */
export function registryAuthHeader(
  reference: ImageReference,
  logins: ReadonlyArray<RegistryLogin> = []
): Effect.Effect<string | undefined> {
  const login = registryLoginFor(reference, logins)
  if (login) {
    return Effect.succeed(
      encodeAuthConfig({
        password: login.password,
        serveraddress: registryServer(reference.domain),
        username: login.username,
      })
    )
  }
  // Kept under the name an image uses, as Docker looks it up: an image that
  // names `registry-1.docker.io` takes that entry, not Docker Hub's.
  const server =
    reference.domain === DOCKER_HUB ? DOCKER_HUB_SERVER : reference.domain
  return relayDockerConfig.pipe(
    Effect.map((config) => {
      const auth = authConfig(config, server)
      return auth && encodeAuthConfig(auth)
    })
  )
}

/** The one of `logins` that `reference` is pulled with, if any. */
export function registryLoginFor(
  reference: ImageReference,
  logins: ReadonlyArray<RegistryLogin>
): RegistryLogin | undefined {
  const registry = registryHost(reference.domain)
  return logins.find((login) => login.registry === registry)
}

/**
 * Runs `use` with the environment that has Compose and buildx log in with
 * `logins`: a Docker config of its own, in a folder only the Relay reads,
 * gone once `use` ends however it ends. It keeps the Relay's own logins for
 * other registries and its other settings, such as proxies. With no logins
 * there is nothing to write, and the Relay's config is read as it is.
 */
export const withRegistryLogins = <A, E, R>(
  dataDirectory: string,
  logins: ReadonlyArray<RegistryLogin>,
  use: (environment: Readonly<Record<string, string>>) => Effect.Effect<A, E, R>
) =>
  logins.length === 0
    ? use({})
    : Effect.acquireUseRelease(
        Effect.tryPromise({
          try: async () => {
            const root = registryConfigDirectory(dataDirectory)
            await mkdir(root, { mode: 0o700, recursive: true })
            return mkdtemp(join(root, "deployment-"))
          },
          catch: unprepared,
        }),
        (directory) =>
          relayDockerConfig.pipe(
            Effect.flatMap((config) =>
              Effect.tryPromise({
                try: () =>
                  writeFile(
                    join(directory, "config.json"),
                    JSON.stringify(configWithLogins(config, logins)),
                    { flag: "wx", mode: 0o600 }
                  ),
                catch: unprepared,
              })
            ),
            Effect.andThen(
              use({
                // buildx keeps its builders beside the config it reads. Its
                // own stay where they were, not in a folder about to go.
                BUILDX_CONFIG:
                  process.env.BUILDX_CONFIG ||
                  join(relayDockerConfigDirectory(), "buildx"),
                DOCKER_CONFIG: directory,
              })
            )
          ),
        (directory) =>
          Effect.tryPromise(() =>
            rm(directory, { force: true, recursive: true })
          ).pipe(
            // The next start clears what this one couldn't.
            Effect.catch((cause) =>
              Effect.logError(
                "Could not remove a deployment's registry logins",
                cause
              )
            )
          )
      )

const unprepared = (cause: unknown) =>
  new Error("The Relay couldn't write the App's registry logins", { cause })

/** Removes what a Relay that stopped mid-deployment left of its logins. */
export const clearRegistryLogins = (dataDirectory: string) =>
  Effect.tryPromise(() =>
    rm(registryConfigDirectory(dataDirectory), {
      force: true,
      recursive: true,
    })
  )

function registryConfigDirectory(dataDirectory: string): string {
  return join(dataDirectory, "registry-logins")
}

function relayDockerConfigDirectory(): string {
  return readSetting(
    text("DOCKER_CONFIG").pipe(Config.withDefault(join(homedir(), ".docker"))),
    environmentSettings(process.env)
  )
}

// The Relay's own Docker config, or undefined without one it can read.
const relayDockerConfig: Effect.Effect<unknown> = Effect.suspend(() =>
  Effect.tryPromise(() =>
    readFile(join(relayDockerConfigDirectory(), "config.json"), "utf8")
  ).pipe(
    Effect.map((text) =>
      Result.getOrUndefined(Result.try((): unknown => JSON.parse(text)))
    ),
    Effect.orElseSucceed(() => undefined)
  )
)

function configWithLogins(
  config: unknown,
  logins: ReadonlyArray<RegistryLogin>
) {
  const {
    auths,
    // A helper is asked in place of `auths`, and the image ships none.
    credHelpers: _helpers,
    credsStore: _store,
    // Its contexts are in the Relay's own config folder, not this one.
    currentContext: _context,
    ...settings
  } = Predicate.isObject(config) ? (config as Record<string, unknown>) : {}
  const registries = new Set(logins.map((login) => login.registry))
  return {
    ...settings,
    auths: Object.fromEntries([
      ...Object.entries(Predicate.isObject(auths) ? auths : {}).filter(
        ([server]) => !registries.has(registryHost(server))
      ),
      ...logins.flatMap(({ password, registry, username }) => {
        const auth = Buffer.from(`${username}:${password}`).toString("base64")
        return configServers(registry).map((server) => [server, { auth }])
      }),
    ]),
  }
}

// The keys Docker looks a registry's login up by. An image can name Docker
// Hub's own host, which it doesn't take for Docker Hub.
const configServers = (registry: string) =>
  registry === DOCKER_HUB
    ? [DOCKER_HUB_SERVER, "registry-1.docker.io"]
    : [registry]

function registryServer(domain: string): string {
  return registryHost(domain) === DOCKER_HUB ? DOCKER_HUB_SERVER : domain
}

function authConfig(config: unknown, server: string): AuthConfig | undefined {
  if (!Predicate.isObject(config) || !("auths" in config)) return undefined
  const auths = config.auths
  if (!Predicate.isObject(auths)) return undefined
  // An exact key first, then one saved with a scheme or path.
  const entries = Object.entries(auths)
  const entry =
    entries.find(([key]) => key === server) ??
    entries.find(([key]) => hostname(key) === hostname(server))
  if (!entry || !Predicate.isObject(entry[1])) return undefined
  const value = entry[1] as Record<string, unknown>
  const text = (name: string) =>
    Predicate.isString(value[name]) && value[name] ? value[name] : undefined
  let username = text("username")
  let password = text("password")
  const encoded = text("auth")
  if (encoded) {
    const decoded = Buffer.from(encoded, "base64").toString("utf8")
    const separator = decoded.indexOf(":")
    if (separator > 0) {
      username = decoded.slice(0, separator)
      password = decoded.slice(separator + 1)
    }
  }
  const identitytoken = text("identitytoken")
  if (!username && !identitytoken) return undefined
  return {
    ...(identitytoken ? { identitytoken } : {}),
    ...(password ? { password } : {}),
    serveraddress: server,
    ...(username ? { username } : {}),
  }
}

function hostname(server: string): string {
  const withoutScheme = server.replace(/^https?:\/\//u, "")
  return withoutScheme.split("/")[0] ?? withoutScheme
}

// URL-safe base64 of the JSON, padded, which is how the daemon reads it.
function encodeAuthConfig(auth: AuthConfig): string {
  return Buffer.from(JSON.stringify(auth))
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
}
