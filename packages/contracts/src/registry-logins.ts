import { z } from "zod"

// Logins for private container registries. Hearth keeps them encrypted and
// sends an App's own with each deployment, and with each check of its image,
// the way a GitHub deployment carries its checkout token. The Relay uses them
// for that one request and keeps none.

const DOCKER_HUB = "docker.io"
// Every name people and Docker's own tools know Docker Hub by.
const DOCKER_HUB_HOSTS = new Set([
  DOCKER_HUB,
  "hub.docker.com",
  "index.docker.io",
  "registry-1.docker.io",
  "registry.hub.docker.com",
  "www.docker.com",
  "www.docker.io",
])

/** A registry's host as logins and images are matched by it. */
export function registryHost(value: string): string {
  const host =
    value
      .trim()
      .replace(/^https?:\/\//iu, "")
      .split("/")[0]
      ?.toLowerCase() ?? ""
  return DOCKER_HUB_HOSTS.has(host) ? DOCKER_HUB : host
}

/**
 * The registry an image is pulled from, by Docker's rule: a first part with
 * a dot or a port, or `localhost`, is a registry, and any other image is on
 * Docker Hub. Null while there is no image to read.
 */
export function imageRegistry(image: string): string | null {
  const name = image.trim()
  if (!name) return null
  const slash = name.indexOf("/")
  const first = slash === -1 ? "" : name.slice(0, slash)
  return /[.:]/u.test(first) || first === "localhost"
    ? registryHost(first)
    : DOCKER_HUB
}

/** What someone calls a registry: Docker Hub by its name. */
export function registryLabel(registry: string): string {
  return registry === DOCKER_HUB ? "Docker Hub" : registry
}

// A host an image reference can name, so a login for one that never matches
// isn't kept: a dotted name, `localhost`, or any name with a port.
const REGISTRY_HOST =
  /^(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?=:)|\[[a-f0-9:]+\])(?::\d{1,5})?$/u

export const registryHostSchema = z
  .string()
  .max(255)
  .transform(registryHost)
  .pipe(
    z.string().regex(REGISTRY_HOST, "Enter a registry host, such as ghcr.io")
  )

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u

// Docker writes a login as `username:password`, so a colon would move part
// of the username into the password.
export const registryUsernameSchema = z
  .string()
  .trim()
  .min(1, "Enter a username")
  .max(255)
  .refine(
    (value) => !value.includes(":") && !CONTROL_CHARACTERS.test(value),
    "A username can't have a colon"
  )

// Room for a Google service account's JSON key, line breaks and all.
export const registryPasswordSchema = z
  .string()
  .min(1, "Enter a password or token")
  .max(16_384)
  .refine((value) => !value.includes("\0"), "Enter a password or token")

export const registryLoginSchema = z
  .object({
    password: registryPasswordSchema,
    registry: registryHostSchema,
    username: registryUsernameSchema,
  })
  .strict()
export type RegistryLogin = z.infer<typeof registryLoginSchema>

/** How many logins one App uses at most. */
export const MAXIMUM_APP_REGISTRY_LOGINS = 16

/** An App's logins: Docker's config holds one for each registry. */
export const registryLoginsSchema = z
  .array(registryLoginSchema)
  .max(MAXIMUM_APP_REGISTRY_LOGINS)
  .refine(
    (logins) =>
      new Set(logins.map((login) => login.registry)).size === logins.length,
    "An App can use one login for each registry"
  )
