import { z } from "zod"

import {
  appBrickDeploy,
  appBrickProblem,
  type AppBrickDeploy,
} from "./app-bricks.js"
import {
  brickAnswers,
  brickIdSchema,
  brickInputRequired,
  brickInputs,
  brickRecipeSchema,
  brickTemplateReferences,
  fillBrickTemplate,
  type BrickInput,
  type BrickInputValue,
  type BrickRecipe,
} from "./brick-recipe.js"
import {
  CPU_LIMIT_MILLIS_PER_CORE,
  MINIMUM_CPU_LIMIT_MILLIS,
  MINIMUM_MEMORY_LIMIT_BYTES,
} from "./resource-limits.js"
import type { WebRouteWww } from "./web-routes.js"

/**
 * The Kiln file: a Brick kept in the repository it deploys, with the
 * settings Hearth holds for what it makes. The spec is
 * `apps/bricks/docs/kiln-file.md`.
 *
 * It is a `kiln.brick/v2` recipe and reads as one, with what only a
 * repository can say taken out first: who it is (a repository names itself),
 * the folders it keeps by name, the files it mounts, and `settings`. What is
 * left is checked as any Brick is, so the two never drift apart.
 */

/** What a repository may call its Kiln file, at its top, in this order. */
export const kilnFileNames = ["kiln.yaml", "kiln.yml", "kiln.json"] as const

/** As large as a Kiln file may be. */
export const KILN_FILE_MAX_BYTES = 262_144

/** As large as a file it mounts may be, as an App's own typed files are. */
export const KILN_MOUNTED_FILE_MAX_BYTES = 100_000

const containerPathSchema = z
  .string()
  .max(512)
  .regex(/^(?:\/[^:/\0]+)+$/u, "Use an absolute path inside the container")
  .refine(
    (path) => !path.split("/").some((part) => part === "." || part === ".."),
    "Use a path that doesn't climb out of itself"
  )

const volumeNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/u)

/** A folder it keeps: a path, or a path on a volume it names. */
const kilnVolumeSchema = z.union([
  containerPathSchema,
  z.strictObject({ path: containerPathSchema, name: volumeNameSchema }),
])

// Where a mounted file is in the repository: below its top, by a path that
// stays there.
const repositoryPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1_024)
  .transform((path) => path.replace(/^\.\//u, ""))
  .refine(
    (path) =>
      !path.startsWith("/") &&
      !path.includes("\\") &&
      !path.split("/").some((part) => part === "" || /^\.\.?$/u.test(part)),
    "Name a file in the repository, by its path from the top"
  )

const inputKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u)

/**
 * A file it mounts in its container, read-only: one in the repository
 * (`from`), one written here (`content`), or one input's answer (`input`),
 * for a key or a certificate a repository can't hold.
 */
const kilnMountedFileSchema = z
  .strictObject({
    path: containerPathSchema,
    from: repositoryPathSchema.optional(),
    content: z.string().max(KILN_MOUNTED_FILE_MAX_BYTES).optional(),
    input: inputKeySchema.optional(),
  })
  .refine(
    (file) =>
      [file.from, file.content, file.input].filter(
        (value) => value !== undefined
      ).length === 1,
    { message: "Give one of from, content or input" }
  )

const hostTemplateSchema = z.string().trim().min(1).max(512)

const routePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/u, "Use an encoded URL path")

/** A domain its website answers on: a hostname, or one with how. */
const kilnDomainSchema = z.union([
  hostTemplateSchema,
  z.strictObject({
    host: hostTemplateSchema,
    path: routePathSchema.optional(),
    www: z.enum(["none", "redirect", "serve"]).optional(),
  }),
])

const memorySchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?\s*[KMGT]i?B?$/iu, "Write memory like 512M or 2G")
const cpuSchema = z.number().positive().max(1_024)

const kilnLimitSchema = z
  .strictObject({ memory: memorySchema, cpu: cpuSchema })
  .partial()

const kilnLimitsSchema = kilnLimitSchema.extend({
  /** A Compose project's, by service. */
  services: z.record(z.string().min(1).max(64), kilnLimitSchema).optional(),
})

/** What Hearth holds for what a Kiln file makes. */
export const kilnSettingsSchema = z.strictObject({
  domains: z.array(kilnDomainSchema).max(16).optional(),
  limits: kilnLimitsSchema.optional(),
})

export interface KilnVolume {
  /** What it calls the volume, when it does: a folder can then move. */
  name?: string
  path: string
}

export type KilnMountedFile = { path: string } & (
  | { content: string }
  | { from: string }
  | { input: string }
)

export interface KilnDomain {
  /** A hostname, which takes templates. */
  host: string
  path: string | null
  www: WebRouteWww
}

/** The limits of one container. A field it leaves out is its owner's. */
export interface KilnLimit {
  cpuMillis?: number
  memoryBytes?: number
}

/** A Kiln file, read: the App Brick it is, and what it adds to one. */
export interface KilnFile {
  domains: ReadonlyArray<KilnDomain>
  files: ReadonlyArray<KilnMountedFile>
  /**
   * Its limits by service. An image's or a Dockerfile's one container goes
   * by the empty name.
   */
  limits: Readonly<Record<string, KilnLimit>>
  recipe: BrickRecipe
  volumes: ReadonlyArray<KilnVolume>
}

const memoryUnits: Record<string, number> = {
  k: 1024,
  m: 1024 ** 2,
  g: 1024 ** 3,
  t: 1024 ** 4,
}

function memoryBytes(memory: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([KMGT])/iu.exec(memory)
  return match
    ? Math.round(Number(match[1]) * memoryUnits[match[2]!.toLowerCase()]!)
    : Number.NaN
}

function limitOf(
  limit: z.infer<typeof kilnLimitSchema>,
  at: string
): KilnLimit | string {
  const read: KilnLimit = {}
  if (limit.memory !== undefined) {
    const bytes = memoryBytes(limit.memory)
    if (!(bytes >= MINIMUM_MEMORY_LIMIT_BYTES)) {
      return `${at}memory is below what a container needs (${limit.memory})`
    }
    read.memoryBytes = bytes
  }
  if (limit.cpu !== undefined) {
    const millis = Math.round(limit.cpu * CPU_LIMIT_MILLIS_PER_CORE)
    if (millis < MINIMUM_CPU_LIMIT_MILLIS) {
      return `${at}cpu is below what a container needs (${limit.cpu})`
    }
    read.cpuMillis = millis
  }
  return read
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

// A zod problem as one line, with where it is in the file.
function problemOf(error: z.ZodError, under: ReadonlyArray<PropertyKey> = []) {
  const issue = error.issues[0]
  if (!issue) return "It isn't a Kiln file"
  const path = [...under, ...issue.path].map(String).join(".")
  return path === "" ? issue.message : `${path}: ${issue.message}`
}

// A repository's name as a Brick's ID: lowercase, and only what one takes.
function brickIdOf(name: string): string {
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/gu, "-")
    .replace(/^[^a-z0-9]+/u, "")
    .slice(0, 64)
  return brickIdSchema.safeParse(id).success ? id : "app"
}

/** The repository a Kiln file is in, which says who it is. */
export interface KilnFileRepository {
  /** `owner/name`. */
  fullName: string
}

/**
 * Reads a Kiln file's document, or says what is wrong with it. `document`
 * is what its YAML or JSON holds; nothing is read from anywhere else.
 */
export function readKilnFile(
  document: unknown,
  repository: KilnFileRepository
): { file: KilnFile } | { problem: string } {
  if (!isObject(document)) {
    return { problem: "A Kiln file is a document of fields, as a Brick is" }
  }
  const {
    $schema: schema,
    metadata,
    settings: settingsDocument,
    ...rest
  } = document
  if (schema !== undefined && typeof schema !== "string") {
    return { problem: "$schema: Expected a link" }
  }
  if (rest.kind !== "app") {
    return {
      problem:
        rest.kind === "group"
          ? "Kiln reads an App's Kiln file for now; a group's is to come"
          : "kind: A Kiln file is an App's for now (kind: app)",
    }
  }
  const settings = kilnSettingsSchema.safeParse(settingsDocument ?? {})
  if (!settings.success) {
    return { problem: problemOf(settings.error, ["settings"]) }
  }
  if (metadata !== undefined && !isObject(metadata)) {
    return { problem: "metadata: Expected fields" }
  }
  // What only a Kiln file's `deploy` says, taken out of the Brick it is.
  let volumes: Array<KilnVolume> = []
  let files: Array<KilnMountedFile> = []
  let deploy = rest.deploy
  if (isObject(deploy)) {
    const { files: mounted, volumes: kept, ...deployed } = deploy
    if (kept !== undefined) {
      const read = z.array(kilnVolumeSchema).min(1).max(8).safeParse(kept)
      if (!read.success) {
        return { problem: problemOf(read.error, ["deploy", "volumes"]) }
      }
      volumes = read.data.map((volume) =>
        typeof volume === "string" ? { path: volume } : volume
      )
    }
    if (mounted !== undefined) {
      const read = z
        .array(kilnMountedFileSchema)
        .min(1)
        .max(16)
        .safeParse(mounted)
      if (!read.success) {
        return { problem: problemOf(read.error, ["deploy", "files"]) }
      }
      files = read.data.map(({ content, from, input, path }) =>
        from !== undefined
          ? { from, path }
          : input !== undefined
            ? { input, path }
            : { content: content ?? "", path }
      )
    }
    deploy = {
      ...deployed,
      ...(volumes.length > 0 && { volumes: volumes.map(({ path }) => path) }),
    }
  }
  const domains: Array<KilnDomain> = (settings.data.domains ?? []).map(
    (domain) =>
      typeof domain === "string"
        ? { host: domain, path: null, www: "none" }
        : {
            host: domain.host,
            path: domain.path ?? null,
            www: domain.www ?? "none",
          }
  )
  // Its own address, for a variable that needs it: its first domain.
  if (isObject(deploy) && isObject(deploy.env)) {
    const first = domains[0]?.host
    const env: Record<string, unknown> = {}
    for (const [name, value] of Object.entries(deploy.env)) {
      const asks =
        typeof value === "string" &&
        brickTemplateReferences(value).some((reference) =>
          ownAddressNames.has(reference)
        )
      if (asks && first === undefined) {
        return {
          problem: `deploy.env.${name}: It has no address to give until settings.domains names one`,
        }
      }
      env[name] =
        asks && typeof value === "string" && first !== undefined
          ? value
              .replace(/\{\{\s*app\.host\s*\}\}/gu, first)
              .replace(/\{\{\s*app\.url\s*\}\}/gu, `https://${first}`)
          : value
    }
    deploy = { ...deploy, env }
  }
  const [, name = repository.fullName] = repository.fullName.split("/")
  const [owner = repository.fullName] = repository.fullName.split("/")
  const parsed = brickRecipeSchema.safeParse({
    ...rest,
    deploy,
    metadata: {
      author: owner.slice(0, 80),
      id: brickIdOf(name),
      name: name.slice(0, 80),
      summary: `The Kiln file of ${repository.fullName}`.slice(0, 280),
      ...metadata,
    },
  })
  if (!parsed.success) return { problem: problemOf(parsed.error) }
  const recipe = parsed.data
  const deployed = recipe.deploy
  if (deployed === undefined) return { problem: "deploy: Say how it runs" }
  // It builds what it is kept beside: a file in its own repository.
  if (deployed.type === "image") {
    return {
      problem:
        "deploy.type: A Kiln file builds from its repository for now: a dockerfile or compose file, by its path",
    }
  }
  if (deployed.path === undefined) {
    return {
      problem: `deploy.path: Name the ${deployed.type === "compose" ? "Compose file" : "Dockerfile"} in the repository`,
    }
  }
  const unrun = appBrickProblem(recipe)
  if (unrun !== null) return { problem: `deploy: ${unrun}` }
  if (deployed.type === "compose" && files.length > 0) {
    return {
      problem:
        "deploy.files: A Compose file mounts its own files, from beside it",
    }
  }
  const inputs = brickInputs(recipe)
  const taken = new Set<string>()
  for (const { path } of [...volumes, ...files]) {
    if (taken.has(path)) {
      return { problem: `deploy: ${path} is mounted twice` }
    }
    taken.add(path)
  }
  const named = volumes.flatMap(({ name: volume }) => volume ?? [])
  const twice = named.find((volume, index) => named.indexOf(volume) < index)
  if (twice !== undefined) {
    return { problem: `deploy.volumes: Two folders are on ${twice}` }
  }
  for (const file of files) {
    if ("input" in file && !inputs.some(({ key }) => key === file.input)) {
      return { problem: `deploy.files: No input is named ${file.input}` }
    }
  }
  const known = new Set([
    "brick.id",
    "brick.name",
    ...inputs.map(({ key }) => key),
  ])
  for (const { host } of domains) {
    const unknown = brickTemplateReferences(host).find(
      (reference) => !known.has(reference)
    )
    if (unknown !== undefined) {
      return { problem: `settings.domains: Nothing is named ${unknown}` }
    }
  }
  const web = (deployed.ports ?? []).some(
    (port) => (port.expose ?? "http") === "http"
  )
  if (domains.length > 0 && !web) {
    return {
      problem:
        "settings.domains: A domain needs a port its website answers on, in deploy.ports",
    }
  }
  const limits: Record<string, KilnLimit> = {}
  const { services, ...own } = settings.data.limits ?? {}
  if (deployed.type === "compose") {
    if (Object.keys(own).length > 0) {
      return {
        problem:
          "settings.limits: A Compose project's limits are each service's, under services",
      }
    }
    for (const [service, limit] of Object.entries(services ?? {})) {
      const read = limitOf(limit, `settings.limits.services.${service}: `)
      if (typeof read === "string") return { problem: read }
      if (Object.keys(read).length > 0) limits[service] = read
    }
  } else {
    if (services !== undefined) {
      return {
        problem:
          "settings.limits.services: Only a Compose project has services",
      }
    }
    const read = limitOf(own, "settings.limits: ")
    if (typeof read === "string") return { problem: read }
    if (Object.keys(read).length > 0) limits[""] = read
  }
  return { file: { domains, files, limits, recipe, volumes } }
}

const ownAddressNames: ReadonlySet<string> = new Set(["app.host", "app.url"])

/**
 * The inputs a Kiln file asks that these answers leave without a value:
 * each a required one that has no default, follows nothing that gives it
 * one, and isn't a secret Kiln makes. A deployment waits for them.
 */
export function kilnFileUnanswered(
  file: Pick<KilnFile, "recipe">,
  given: Readonly<Record<string, BrickInputValue>>
): Array<BrickInput> {
  const inputs = brickInputs(file.recipe)
  const answers = brickAnswers(inputs, given)
  return inputs.filter(
    (input) =>
      brickInputRequired(input) &&
      !(input.type === "secret" && input.generate === true) &&
      (!Object.hasOwn(answers, input.key) || answers[input.key] === "")
  )
}

const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/u

/** A domain a Kiln file names, with its answers in. */
export interface KilnInstalledDomain {
  hostname: string
  path: string | null
  www: WebRouteWww
}

/** A file it mounts, with what it holds or where that is in the repository. */
export type KilnInstalledFile = { path: string } & (
  | { content: string }
  | { from: string }
)

/** What a Kiln file makes of an App with these answers. */
export interface KilnInstall {
  /** What it deploys, as an App Brick would: a file in its repository. */
  deploy: Extract<AppBrickDeploy, { type: "compose" | "dockerfile" }>
  domains: Array<KilnInstalledDomain>
  files: Array<KilnInstalledFile>
  limits: Readonly<Record<string, KilnLimit>>
  volumes: ReadonlyArray<KilnVolume>
}

/**
 * What a Kiln file makes with these answers, or what is wrong with them.
 * The answers are every input's as an install keeps them
 * (`brickInstallAnswers`), a secret Kiln made among them.
 */
export function kilnFileInstall(
  file: KilnFile,
  answers: Readonly<Record<string, BrickInputValue>>
): { install: KilnInstall } | { problem: string } {
  const installed = appBrickDeploy(file.recipe, answers)
  if ("problem" in installed) return installed
  const { deploy } = installed
  if (deploy.type === "image") {
    return { problem: "A Kiln file builds from its repository" }
  }
  const filled = (template: string) =>
    fillBrickTemplate(template, (name) =>
      name === "brick.id"
        ? file.recipe.metadata.id
        : name === "brick.name"
          ? file.recipe.metadata.name
          : Object.hasOwn(answers, name)
            ? String(answers[name])
            : undefined
    )
  const domains: Array<KilnInstalledDomain> = []
  for (const domain of file.domains) {
    const hostname = filled(domain.host).trim().toLowerCase()
    // An optional input left blank names no domain.
    if (hostname === "" || hostname.includes("{{")) continue
    if (!hostnamePattern.test(hostname)) {
      return { problem: `${hostname} isn't a domain` }
    }
    if (
      domains.some(
        (other) => other.hostname === hostname && other.path === domain.path
      )
    ) {
      return { problem: `${hostname} is named twice` }
    }
    domains.push({ hostname, path: domain.path, www: domain.www })
  }
  const files: Array<KilnInstalledFile> = []
  for (const mounted of file.files) {
    if ("input" in mounted) {
      // An optional input left blank mounts nothing.
      if (!Object.hasOwn(answers, mounted.input)) continue
      const content = String(answers[mounted.input])
      if (content.length > KILN_MOUNTED_FILE_MAX_BYTES) {
        return { problem: `${mounted.path} is larger than a file may be` }
      }
      files.push({ content, path: mounted.path })
    } else {
      files.push(mounted)
    }
  }
  return {
    install: {
      deploy,
      domains,
      files,
      limits: file.limits,
      volumes: file.volumes,
    },
  }
}
