import {
  instanceAliasSchema,
  sourceReference,
  isContext,
  referenceField,
} from "./instance-alias.js"
import { instanceTagsSchema } from "./instance-tags.js"
import { z } from "zod"

// What an App's settings are, and their rules, are the App's own. Used only
// inside functions: the index re-exports this module.
import { appServiceNameSchema } from "./app-keys.js"
import {
  appEnvironmentAssignment,
  appVariableReference,
} from "./app-environment.js"
import {
  brickConnectionTemplateNames,
  brickIdSchema,
  brickInputValuesSchema,
  brickTemplateProblem,
  type BrickInputValue,
} from "./brick-recipe.js"
import {
  appConfigSchema,
  appMountsSchema,
  appPortSchema,
  appRepositoryPathSchema,
  relayWebRouteInputsSchemaFor,
  webRouteHostnames,
  type AppPort,
  type RelayInstanceWebRouteInput,
} from "./index.js"
import type { HealthCheck } from "./health-check.js"
import {
  CPU_LIMIT_MILLIS_PER_CORE,
  MINIMUM_CPU_LIMIT_MILLIS,
  MINIMUM_MEMORY_LIMIT_BYTES,
} from "./resource-limits.js"

/**
 * The Kiln file: an App's settings, kept in the repository it deploys. The
 * spec is `docs/kiln-file.md`.
 *
 * It says what Hearth's own pages for an App say, in their terms, and
 * nothing they can't. Each part is checked by what checks the same setting
 * saved by hand, so a file and a person are held to the same rules.
 */

/** The format a Kiln file says it is written in, as a Brick says its own. */
export const KILN_FILE_FORMAT = "kiln.file/v1"

/** What a repository may call its Kiln file, at its top, in this order. */
export const kilnFileNames = ["kiln.yaml", "kiln.yml", "kiln.json"] as const

/** As large as a Kiln file may be. */
export const KILN_FILE_MAX_BYTES = 262_144

/** As many variables as a Kiln file may set, and as long as a name may be. */
export const KILN_FILE_MAX_VARIABLES = 1_024
const VARIABLE_NAME_MAX_LENGTH = 256
/** As many Compose services as a Kiln file may limit, as an App may have. */
const MAX_SERVICES = 64
/** As many databases as a Kiln file may make or connect. */
export const KILN_FILE_MAX_DATABASES = 8

// A file in the repository, written `deploy/app.json` or `./deploy/app.json`,
// and then held to what the Source dialog holds a path to.
const repositoryPathSchema = z
  .string()
  .trim()
  .transform((path) => path.replace(/^\.\//u, ""))
  .pipe(z.lazy(() => appRepositoryPathSchema))

const volumeNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,31}$/u,
    "Name a volume in lowercase letters, digits and dashes"
  )

const variableNameSchema = z
  .string()
  .max(
    VARIABLE_NAME_MAX_LENGTH,
    `A variable's name is ${VARIABLE_NAME_MAX_LENGTH} characters at most`
  )
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/u,
    "Name a variable in letters, digits and underscores"
  )

// What the file knows a database by, as a group its members.
const databaseKeySchema = instanceAliasSchema

// A database it makes: one of Kiln's database Bricks, by its ID, with that
// Brick's answers, and the names inside it, each used when it is made.
const databaseSchema = z.strictObject({
  alias: instanceAliasSchema.optional(),
  tags: instanceTagsSchema.optional(),
  brick: brickIdSchema,
  databaseName: z.string().min(1).max(64).optional(),
  inputs: brickInputValuesSchema.optional(),
  username: z.string().min(1).max(64).optional(),
})

const memorySchema = z
  .string()
  .regex(/^\d+(?:\.\d+)?\s*[KMGT]i?B?$/iu, "Write memory like 512M or 2G")
const cpuSchema = z.number().positive().max(1_024)

const limitSchema = z
  .strictObject({ memory: memorySchema, cpu: cpuSchema })
  .partial()

const limitsSchema = limitSchema.extend({
  /** A Compose project's, by service. */
  services: z.record(z.string().min(1).max(64), limitSchema).optional(),
})

// Where a mount is, and whether it is read-only, with the one thing it
// mounts: a volume by its name, a path on the node, a file in the
// repository, or a file written here.
const mountSchema = z
  .strictObject({
    content: z.string().optional(),
    file: repositoryPathSchema.optional(),
    template: z.boolean().optional(),
    host: z.string().optional(),
    path: z.string(),
    readOnly: z.boolean().optional(),
    service: z.string().optional(),
    volume: volumeNameSchema.optional(),
  })
  .refine(
    (mount) =>
      !mount.template ||
      mount.file !== undefined ||
      mount.content !== undefined,
    { message: "Only a file or content mount can be a template" }
  )
  .refine(
    (mount) =>
      [mount.content, mount.file, mount.host, mount.volume].filter(
        (source) => source !== undefined
      ).length === 1,
    { message: "Give one of volume, host, file or content" }
  )

// Read whole and strict: a key Kiln doesn't know is a slip, said back.
const fileSchema = z.strictObject({
  alias: instanceAliasSchema.optional(),
  tags: instanceTagsSchema.optional(),
  $schema: z.string().optional(),
  format: z.literal(KILN_FILE_FORMAT, {
    error: `Say which format it is written in: ${KILN_FILE_FORMAT}`,
  }),
  build: z.strictObject({
    path: repositoryPathSchema,
    type: z.enum(["compose", "dockerfile"]),
  }),
  command: z.string().optional(),
  connect: z
    .record(
      databaseKeySchema,
      z.record(variableNameSchema, z.string().max(8_192))
    )
    .optional(),
  databases: z.record(databaseKeySchema, databaseSchema).optional(),
  environment: z
    .record(
      variableNameSchema,
      z.union([z.string(), z.number().finite(), z.boolean()])
    )
    .refine(
      (variables) => Object.keys(variables).length <= KILN_FILE_MAX_VARIABLES,
      `Too many variables: a file sets ${KILN_FILE_MAX_VARIABLES} at most`
    )
    .or(z.string())
    .optional(),
  healthcheck: z.unknown().optional(),
  limits: limitsSchema.optional(),
  mounts: z.array(mountSchema).optional(),
  ports: z.array(z.unknown()).optional(),
  routes: z.array(z.unknown()).optional(),
})

/** What a Kiln file mounts at a path of its App's container. */
export type KilnMount = {
  template?: boolean
  path: string
  readOnly: boolean
  /** The Compose service it is mounted in, or null for every one. */
  service: string | null
} & (
  | { content: string }
  /** A file in the repository, read at the commit deployed. */
  | { file: string }
  | { host: string }
  /** A volume of its App's, known by this name wherever it is mounted. */
  | { volume: string }
)

/** The limits of one container. A field it leaves out is its owner's. */
export interface KilnLimit {
  cpuMillis?: number
  memoryBytes?: number
}

/**
 * A web route a Kiln file sets: the route as the Add Route dialog saves
 * one, with the two things Hearth keeps beside it. Both are off unless the
 * file says.
 */
export type KilnRoute = RelayInstanceWebRouteInput & {
  /** Whether it is its App's primary address. One route at most is. */
  primary: boolean
  /** The dialog's "Proxy through Cloudflare". */
  proxied: boolean
}

// What a route says of itself that its Relay doesn't keep.
const routeBesideSchema = z.object({
  primary: z.boolean().optional(),
  proxied: z.boolean().optional(),
})

/**
 * A database a Kiln file makes, or connects its App to: one of Kiln's
 * database Bricks with that Brick's answers, and the names its database and
 * login take inside it. Each is used when the database is made.
 */
export interface KilnDatabase {
  alias?: string
  tags?: string[]
  /** The database Brick it is made from, by its ID in Kiln's catalog. */
  brick: string
  databaseName?: string
  inputs: Readonly<Record<string, BrickInputValue>>
  username?: string
}

/** A Kiln file, read: the settings it sets, each as its App keeps them. */
export interface KilnFile {
  alias?: string
  tags?: string[]
  /** What it builds, and from where in its repository. */
  build: { path: string; type: "compose" | "dockerfile" }
  /** Its start command, when it sets one. */
  command?: string
  /**
   * The variables its App gets for reaching each database, by the
   * database's key, each a template of what Kiln gives for it
   * (`brickConnectionTemplateNames`), filled when the App deploys.
   */
  connect: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** The databases it makes or connects, by the key it knows each by. */
  databases: Readonly<Record<string, KilnDatabase>>
  environment: Readonly<Record<string, string>>
  /** Its health check, when it sets one. */
  healthcheck?: HealthCheck
  /**
   * Its limits by service. A Dockerfile's one container goes by the empty
   * name.
   */
  limits: Readonly<Record<string, KilnLimit>>
  mounts: ReadonlyArray<KilnMount>
  ports: ReadonlyArray<AppPort>
  /** Its web routes, each as the Add Route dialog saves one. */
  routes: ReadonlyArray<KilnRoute>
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
  limit: z.infer<typeof limitSchema>,
  at: string
): KilnLimit | KilnFileProblem {
  const refused = (problem: string, written: string | number) => ({
    diagnostic: `${at}${problem} (${written})`,
    problem: `${at}${problem}`,
  })
  const read: KilnLimit = {}
  if (limit.memory !== undefined) {
    const bytes = memoryBytes(limit.memory)
    if (!(bytes >= MINIMUM_MEMORY_LIMIT_BYTES)) {
      return refused("memory is below what a container needs", limit.memory)
    }
    // More than a number holds exactly is no amount of memory.
    if (!Number.isSafeInteger(bytes)) {
      return refused(
        "memory is more than a container can be given",
        limit.memory
      )
    }
    read.memoryBytes = bytes
  }
  if (limit.cpu !== undefined) {
    const millis = Math.round(limit.cpu * CPU_LIMIT_MILLIS_PER_CORE)
    if (millis < MINIMUM_CPU_LIMIT_MILLIS) {
      return refused("cpu is below what a container needs", limit.cpu)
    }
    read.cpuMillis = millis
  }
  return read
}

/**
 * What is wrong with a Kiln file. `problem` says where, and why in words
 * that quote nothing the file holds. `diagnostic` is there when the whole
 * account does quote it, a limit or a hostname as it is written: it is for
 * whoever is shown the file's problem on a page.
 */
export interface KilnFileProblem {
  problem: string
  diagnostic?: string
}

// A zod problem as one line, with where it is in the file. A rule written
// for this format can quote what it refuses; zod's own say only what they
// expected.
function problemOf(
  error: z.ZodError,
  under: ReadonlyArray<PropertyKey> = []
): KilnFileProblem {
  const issue = error.issues[0]
  if (!issue) return { problem: "It isn't a Kiln file" }
  const path = [...under, ...issue.path].map(String).join(".")
  const at = path === "" ? "" : `${path}: `
  return issue.code === "custom"
    ? {
        diagnostic: `${at}${issue.message}`,
        problem: `${at}It can't be used as it is written`,
      }
    : { problem: `${at}${issue.message}` }
}

// What a `connect` template may name: what reaching a database gives, as a
// group member's may.
const connectionNames: ReadonlySet<string> = new Set(
  brickConnectionTemplateNames
)

// A volume's ID only while a mount is checked: which volume a name is, is
// its App's to say.
const SOME_VOLUME = "0".repeat(40)

/**
 * Reads a Kiln file's document, or says what is wrong with it. `document`
 * is what its YAML or JSON holds; nothing is read from anywhere else.
 */
export function readKilnFile(
  document: unknown
): { file: KilnFile } | KilnFileProblem {
  const read = fileSchema.safeParse(document)
  if (!read.success) return problemOf(read.error)
  const { build } = read.data
  const compose = build.type === "compose"
  // A Compose file says how each of its services starts, is checked and is
  // published, as Hearth's pages leave those to it.
  for (const part of ["command", "healthcheck", "ports"] as const) {
    if (compose && read.data[part] !== undefined) {
      return { problem: `${part}: A Compose file says its own` }
    }
  }
  const command = appConfigSchema.shape.command.safeParse(
    read.data.command ?? ""
  )
  if (!command.success) return problemOf(command.error, ["command"])
  const healthcheck = appConfigSchema.shape.healthcheck.safeParse(
    read.data.healthcheck
  )
  if (!healthcheck.success) {
    return problemOf(healthcheck.error, ["healthcheck"])
  }
  const environment: Record<string, string> = {}
  const raw = read.data.environment
  const entries: Array<[string, string | number | boolean]> = []
  if (typeof raw === "string") {
    const seen = new Set<string>()
    for (const [index, line] of raw.split("\n").entries()) {
      if (!line.trim() || line.trim().startsWith("#")) continue
      const entry = appEnvironmentAssignment(line)
      if (
        !entry ||
        !variableNameSchema.safeParse(entry.name).success ||
        entry.name === "__proto__"
      )
        return {
          problem: "environment line " + (index + 1) + ": Expected NAME=value",
        }
      if (seen.has(entry.name))
        return {
          problem: "environment: The file sets " + entry.name + " twice",
        }
      seen.add(entry.name)
      entries.push([entry.name, entry.value])
    }
  } else entries.push(...Object.entries(raw ?? {}))
  for (const [name, value] of entries) {
    const line = String(value)
    if (/[\r\n]/u.test(line)) {
      return { problem: `environment.${name}: A variable is one line` }
    }
    if (
      /^\{\{\s*[\w-]+\./u.test(line) &&
      !appVariableReference(line) &&
      !sourceReference(line)
    )
      return { problem: "environment." + name + ": Invalid variable reference" }
    environment[name] = line
  }
  // Its databases, and what its App gets for reaching each.
  const databases: Record<string, KilnDatabase> = {}
  const declared = Object.entries(read.data.databases ?? {})
  if (declared.length > KILN_FILE_MAX_DATABASES) {
    return {
      problem: `databases: Too many databases: a file names ${KILN_FILE_MAX_DATABASES} at most`,
    }
  }
  for (const [key, database] of declared) {
    databases[key] = {
      brick: database.brick,
      ...(database.tags && { tags: database.tags }),
      ...(database.alias && { alias: database.alias }),
      ...(database.databaseName === undefined
        ? {}
        : { databaseName: database.databaseName }),
      inputs: database.inputs ?? {},
      ...(database.username === undefined
        ? {}
        : { username: database.username }),
    }
  }
  const connect: Record<string, Record<string, string>> = {}
  const given = new Set(Object.keys(environment))
  for (const [key, variables] of Object.entries(read.data.connect ?? {})) {
    if (!Object.hasOwn(databases, key)) {
      return { problem: `connect.${key}: No database is named ${key}` }
    }
    for (const [name, template] of Object.entries(variables)) {
      const at = `connect.${key}.${name}`
      if (given.has(name)) {
        return { problem: `${at}: The file sets this variable twice` }
      }
      given.add(name)
      if (/[\r\n]/u.test(template)) {
        return { problem: `${at}: A variable is one line` }
      }
      const problem = brickTemplateProblem(template, connectionNames)
      if (problem !== null) {
        return {
          problem: `${at}: ${problem}. A database gives ${brickConnectionTemplateNames.join(", ")}`,
        }
      }
    }
    connect[key] = { ...variables }
  }
  // A database placeholder is the same grant as a whole-field connect
  // entry. It can only refer to a database declared by this file.
  for (const [name, value] of Object.entries(environment)) {
    const ref = sourceReference(value)
    if (!ref || isContext(ref.key) || !Object.hasOwn(databases, ref.key))
      continue
    const field = brickConnectionTemplateNames.find(
      (f) => referenceField(f) === ref.field
    )
    if (!field)
      return {
        problem:
          "environment." +
          name +
          ": Unknown database or field " +
          ref.key +
          "." +
          ref.field,
      }
    const fields = Object.hasOwn(connect, ref.key)
      ? connect[ref.key]!
      : (connect[ref.key] = {})
    fields[name] = "{{ " + field + " }}"
    delete environment[name]
  }
  if (given.size > KILN_FILE_MAX_VARIABLES) {
    return {
      problem: `Too many variables: a file sets ${KILN_FILE_MAX_VARIABLES} at most`,
    }
  }
  // Each port as publishing one by hand saves it, over TCP unless it says.
  const ports = z
    .array(appPortSchema)
    .max(32)
    .safeParse(
      (read.data.ports ?? []).map((port) =>
        typeof port === "object" && port !== null
          ? { protocol: "tcp", ...port }
          : port
      )
    )
  if (!ports.success) return problemOf(ports.error, ["ports"])
  const published = new Set<string>()
  for (const port of ports.data) {
    const key = `${port.containerPort}/${port.protocol}`
    if (published.has(key)) {
      return { problem: `ports: ${key} is published twice` }
    }
    published.add(key)
  }
  // Each mount as adding one by hand saves it: a file is read-only unless
  // it says otherwise, and anything else is written to.
  const mounts: Array<KilnMount> = (read.data.mounts ?? []).map((mount) => {
    const where = {
      path: mount.path,
      ...(mount.template ? { template: true } : {}),
      readOnly:
        mount.readOnly ??
        (mount.file !== undefined || mount.content !== undefined),
      service: mount.service ?? null,
    }
    return mount.volume !== undefined
      ? { ...where, volume: mount.volume }
      : mount.host !== undefined
        ? { ...where, host: mount.host }
        : mount.file !== undefined
          ? { ...where, file: mount.file }
          : { ...where, content: mount.content ?? "" }
  })
  const service = mounts.find((mount) => mount.service !== null)
  if (!compose && service !== undefined) {
    return { problem: "mounts: Only a Compose project has services" }
  }
  const mounted = appMountsSchema.safeParse(
    mounts.map((mount, index) => ({
      id: `kilnfile${String(index).padStart(2, "0")}`,
      readOnly: mount.readOnly,
      service: mount.service,
      source:
        "volume" in mount
          ? { type: "volume", volumeId: SOME_VOLUME }
          : "host" in mount
            ? { path: mount.host, type: "host" }
            : {
                content: "content" in mount ? mount.content : "",
                type: "file",
              },
      target: mount.path,
    }))
  )
  if (!mounted.success) return problemOf(mounted.error, ["mounts"])
  const limits: Record<string, KilnLimit> = {}
  const { services, ...own } = read.data.limits ?? {}
  if (compose) {
    if (Object.keys(own).length > 0) {
      return {
        problem:
          "limits: A Compose project's limits are each service's, under services",
      }
    }
    const named = Object.entries(services ?? {})
    if (named.length > MAX_SERVICES) {
      return {
        problem: `limits.services: Too many services: a file limits ${MAX_SERVICES} at most`,
      }
    }
    for (const [name, limit] of named) {
      // As a mount's service is named, and a route's.
      if (!appServiceNameSchema.safeParse(name).success) {
        return {
          problem: `limits.services.${name}: That isn't a Compose service's name`,
        }
      }
      const set = limitOf(limit, `limits.services.${name}: `)
      if ("problem" in set) return set
      if (Object.keys(set).length > 0) limits[name] = set
    }
  } else {
    if (services !== undefined) {
      return { problem: "limits.services: Only a Compose project has services" }
    }
    const set = limitOf(own, "limits: ")
    if ("problem" in set) return set
    if (Object.keys(set).length > 0) limits[""] = set
  }
  // Each route as the Add Route dialog saves one, by its fields and under
  // its rules. Which route is which, and whose, are Hearth's to say.
  const asked = read.data.routes ?? []
  const misplaced = asked.findIndex(
    (route) =>
      typeof route === "object" &&
      route !== null &&
      ("id" in route || "kilnFile" in route)
  )
  if (misplaced !== -1) {
    return {
      problem: `routes.${misplaced}: id and kilnFile aren't a file's to set`,
    }
  }
  const beside: Array<Pick<KilnRoute, "primary" | "proxied">> = []
  const relayed: Array<unknown> = []
  for (const [index, route] of asked.entries()) {
    if (typeof route !== "object" || route === null) {
      beside.push({ primary: false, proxied: false })
      relayed.push(route)
      continue
    }
    const { primary, proxied, ...rest } = route as Record<string, unknown>
    const said = routeBesideSchema.safeParse({ primary, proxied })
    if (!said.success) {
      return problemOf(said.error, ["routes", index])
    }
    beside.push({
      primary: said.data.primary ?? false,
      proxied: said.data.proxied ?? false,
    })
    relayed.push({
      path: null,
      // A Dockerfile's one container goes by this name.
      ...(compose ? {} : { service: "app" }),
      ...(rest.redirect ? { targetPort: null } : {}),
      ...rest,
    })
  }
  const parsed = relayWebRouteInputsSchemaFor("app").safeParse(relayed)
  if (!parsed.success) return problemOf(parsed.error, ["routes"])
  const routes: Array<KilnRoute> = parsed.data.map((route, index) => ({
    ...route,
    ...beside[index]!,
  }))
  // An App has one primary address, and it is somewhere it serves.
  const primaries = routes.filter((route) => route.primary)
  if (primaries.length > 1) {
    return { problem: "routes: Only one route can be the primary address" }
  }
  if (primaries[0]?.redirect) {
    return {
      problem: "routes: A route that redirects can't be the primary address",
    }
  }
  // Cloudflare's proxy is a name's, not a route's: every route of a name,
  // and of its www name, says the same.
  const through = new Map<string, boolean>()
  for (const route of routes) {
    for (const hostname of webRouteHostnames(route)) {
      if ((through.get(hostname) ?? route.proxied) !== route.proxied) {
        return {
          diagnostic: `routes: ${hostname} is proxied by one route and not by another. Say the same for each.`,
          problem:
            "routes: A name is proxied by one route and not by another. Say the same for each.",
        }
      }
      through.set(hostname, route.proxied)
    }
  }
  return {
    file: {
      ...(read.data.tags && { tags: read.data.tags }),
      ...(read.data.alias && { alias: read.data.alias }),
      build,
      ...(read.data.command === undefined ? {} : { command: command.data }),
      connect,
      databases,
      environment,
      ...(healthcheck.data === undefined
        ? {}
        : { healthcheck: healthcheck.data }),
      limits,
      mounts,
      ports: ports.data,
      routes,
    },
  }
}
