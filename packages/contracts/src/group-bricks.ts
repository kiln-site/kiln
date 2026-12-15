import { isContext, sourceReference, referenceField } from "./instance-alias.js"
import {
  appBrickDeploy,
  appBrickProblem,
  type AppBrickDeploy,
  type AppBrickPublishedPort,
  type AppBrickWeb,
} from "./app-bricks.js"
import {
  BRICK_FORMAT,
  brickAnswers,
  brickAnswersProblem,
  brickConnectionTemplateNames,
  brickIdSchema,
  brickInputs,
  brickTemplateReferences,
  fillBrickTemplate,
  type BrickGroupMember,
  type BrickInputValue,
  type BrickRecipe,
} from "./brick-recipe.js"

// Resolve App references once per catalog snapshot. A group inherits
// each App's input definitions verbatim. Duplicate keys fail validation,
// so two members cannot silently share a secret or destination.
export function resolveGroupApps<T extends BrickRecipe>(
  recipe: T,
  catalog: ReadonlyArray<BrickRecipe>
): T {
  if (!recipe.group) return recipe
  const inputs = [...brickInputs(recipe)]
  const members: Record<string, BrickGroupMember> = {}
  for (const [key, member] of Object.entries(recipe.group.members)) {
    if (!("brick" in member) || member.kind !== "app") {
      members[key] = member
      continue
    }
    const child = catalog.find(
      (candidate) => candidate.metadata.id === member.brick
    )
    if (
      child?.kind !== "app" ||
      !child.deploy ||
      member.inputs ||
      appBrickProblem(child) !== null
    ) {
      throw new Error(
        `Use an App Brick from this catalog with its own inputs (${key})`
      )
    }
    const deploy = { ...child.deploy }
    const inherited = brickInputs(child)
    const supplied = new Set<string>()
    if (deploy.type === "compose" && deploy.env && member.connect) {
      // A connection supplies these variables. Skip the standalone
      // questions used only by their templates, keeping shared inputs.
      const env = { ...deploy.env }
      for (const variables of Object.values(member.connect)) {
        for (const name of Object.keys(variables)) {
          if (!Object.hasOwn(env, name)) continue
          for (const ref of brickTemplateReferences(env[name]!))
            supplied.add(ref)
          delete env[name]
        }
      }
      for (const value of Object.values(env)) {
        for (const ref of brickTemplateReferences(value)) supplied.delete(ref)
      }
      for (const input of inherited) {
        for (const rule of input.suggest ?? []) supplied.delete(rule.when)
      }
      deploy.env = env
    }
    inputs.push(
      ...inherited.filter(
        (input) =>
          input.type !== "text" || input.destination || !supplied.has(input.key)
      )
    )
    const tags = [...new Set([...(child.tags ?? []), ...(member.tags ?? [])])]
    members[key] = {
      ...(tags.length && { tags }),
      ...(member.alias && { alias: member.alias }),
      kind: "app",
      deploy,
      ...(member.connect ? { connect: member.connect } : {}),
    }
  }
  return { ...recipe, ...(inputs.length ? { inputs } : {}), group: { members } }
}

/** What reaching a member gives the member connected to it, by template name. */
export type GroupConnection = Readonly<
  Record<(typeof brickConnectionTemplateNames)[number], string>
>

/** A database a group makes: which Brick, and its answers. */
export interface GroupBrickDatabase {
  /** The database Brick it is made from, by its ID in the group's catalog. */
  brick: string
  /** What the group calls it. */
  key: string
  variables: Record<string, BrickInputValue>
}

/** An App a group makes, written in the group. */
export interface GroupBrickApp {
  endpoint?: AppBrickWeb
  destination?: AppBrickDeploy["destination"]
  /** The members it reaches, and the variables it gets for each. */
  connect: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** The variables its recipe sets itself, each with its template filled. */
  environment: Record<string, string>
  key: string
  /**
   * What it runs: an image, or the Dockerfile or Compose file its recipe
   * carries, as written.
   */
  runs:
    | { image: string; type: "image" }
    | { content: string; type: "compose" | "dockerfile" }
  /** Its start command, when its recipe gives one. */
  command?: string
  /** What it is called. Without one, it takes the group's name. */
  name?: string
  /** The ports it publishes on its Relay, when its recipe has public ones. */
  ports?: ReadonlyArray<AppBrickPublishedPort>
  /** The command it is ready by, when its recipe gives one. */
  ready?: string
  /** The folders it keeps across deployments, each on a volume. */
  volumes: ReadonlyArray<string>
  /** Where its website answers, when its recipe says. */
  web?: AppBrickWeb
}

export interface GroupBrickInstall {
  /** The group's answers, which a connection's variables can use too. */
  answers: Record<string, BrickInputValue>
  /** Made after the databases, connected to them. */
  apps: Array<GroupBrickApp>
  /** Made first. */
  databases: Array<GroupBrickDatabase>
}

const isBrickMember = (
  member: BrickGroupMember
): member is Extract<BrickGroupMember, { brick: unknown }> => "brick" in member

// An App written in a group, as the App Brick it would be alone.
function memberRecipe(
  recipe: BrickRecipe,
  member: Exclude<BrickGroupMember, { brick: unknown }>
): BrickRecipe {
  return {
    format: BRICK_FORMAT,
    kind: "app",
    metadata: recipe.metadata,
    ...(recipe.inputs ? { inputs: recipe.inputs } : {}),
    ...(member.deploy ? { deploy: member.deploy } : {}),
  }
}

/**
 * Why Kiln can't install this group yet, or null when it can. It names the
 * first thing the Brick does that Kiln doesn't for a group.
 */
export function groupBrickProblem(recipe: BrickRecipe): string | null {
  if (recipe.kind !== "group" || recipe.group === undefined) {
    return "This isn't a group Brick"
  }
  const members = Object.entries(recipe.group.members)
  for (const [key, member] of members) {
    if (isBrickMember(member)) {
      if (member.kind === "app")
        return "Resolve App references from a catalog first"
      if (!brickIdSchema.safeParse(member.brick).success) {
        return `Kiln installs a group's members from its own catalog only (${key})`
      }
      if (member.connect !== undefined) {
        return `Kiln doesn't connect a member made from another Brick yet (${key})`
      }
      continue
    }
    if (member.kind !== "app") {
      return `Kiln doesn't install a ${member.kind} written in a group yet (${key})`
    }
    // A file in a source would need one chosen for each member when the
    // group is installed, which nothing asks for yet.
    if (
      member.deploy === undefined ||
      (member.deploy.type !== "image" && member.deploy.path !== undefined)
    ) {
      return `Kiln installs an App written in a group from an image, or a file its recipe carries (${key})`
    }
    const unrun = appBrickProblem(memberRecipe(recipe, member))
    if (unrun !== null) return `${unrun} (${key})`
    for (const target of Object.keys(member.connect ?? {})) {
      const reached = recipe.group.members[target]
      if (!reached) return `Missing member ${target}`
      if (isBrickMember(reached)) continue
      const ports =
        reached.deploy?.ports?.filter((port) => port.expose === "private") ?? []
      const [port] = ports
      if (
        member.deploy.type !== "compose" ||
        ports.length !== 1 ||
        !port ||
        typeof port.port !== "number" ||
        (port.protocol ?? "tcp") !== "tcp"
      ) {
        return `Connect a Compose App to a single fixed private TCP port (${key} to ${target})`
      }
    }
  }
  return null
}

/**
 * What a group Brick makes with these answers, or what is wrong with the
 * Brick or the answers. Whether each member's Brick is a database's is for
 * whoever has the catalog to say.
 */
export function groupBrickInstall(
  recipe: BrickRecipe,
  given: Readonly<Record<string, BrickInputValue>>
): { install: GroupBrickInstall } | { problem: string } {
  const problem = groupBrickProblem(recipe)
  if (problem !== null || recipe.group === undefined) {
    return { problem: problem ?? "This isn't a group Brick" }
  }
  const inputs = brickInputs(recipe)
  const unknown = Object.keys(given).find(
    (key) => !inputs.some((input) => input.key === key)
  )
  if (unknown !== undefined) {
    return { problem: `This Brick doesn't ask for ${unknown}` }
  }
  const answers = brickAnswers(inputs, given)
  const refused = brickAnswersProblem(inputs, answers)
  if (refused !== null) return { problem: refused.message }
  const answered = (template: string) =>
    fillBrickTemplate(template, (name) =>
      Object.hasOwn(answers, name) ? String(answers[name]) : undefined
    )
  const install: GroupBrickInstall = { answers, apps: [], databases: [] }
  for (const [key, member] of Object.entries(recipe.group.members)) {
    if (isBrickMember(member)) {
      install.databases.push({
        brick: member.brick,
        key,
        // An answer written as text takes the group's templates.
        variables: Object.fromEntries(
          Object.entries(member.inputs ?? {}).map(([name, value]) => [
            name,
            typeof value === "string" ? answered(value) : value,
          ])
        ),
      })
      continue
    }
    const installed = appBrickDeploy(memberRecipe(recipe, member), answers)
    if ("problem" in installed) return { problem: installed.problem }
    const { deploy } = installed
    // `groupBrickProblem` refused a member whose file is in a source.
    if (deploy.type !== "image" && deploy.content === undefined) {
      return {
        problem: `Kiln installs ${key} from an image, or a file its recipe carries`,
      }
    }
    // Local names remain the keys in this recipe, even when an instance
    // is given another alias on installation.
    const connect = { ...member.connect }
    for (const [name, value] of Object.entries(deploy.environment)) {
      const ref = sourceReference(value)
      if (!ref || isContext(ref.key)) continue
      const field = brickConnectionTemplateNames.find(
        (f) => referenceField(f) === ref.field
      )
      if (
        !field ||
        ref.key === key ||
        !Object.hasOwn(recipe.group.members, ref.key)
      )
        return {
          problem: "Unknown group reference " + ref.key + "." + ref.field,
        }
      if (Object.values(connect).some((vars) => Object.hasOwn(vars, name)))
        return { problem: "Duplicate connection for " + name }
      connect[ref.key] = {
        ...(Object.hasOwn(connect, ref.key) ? connect[ref.key] : {}),
        [name]: "{{ " + field + " }}",
      }
      delete deploy.environment[name]
    }
    const privatePort = member.deploy?.ports?.find(
      (port) => port.expose === "private"
    )
    install.apps.push({
      ...(privatePort && typeof privatePort.port === "number"
        ? {
            endpoint: {
              port: privatePort.port,
              ...(privatePort.service ? { service: privatePort.service } : {}),
            },
          }
        : {}),
      ...(deploy.destination ? { destination: deploy.destination } : {}),
      ...(installed.deploy.command === undefined
        ? {}
        : { command: installed.deploy.command }),
      connect,
      environment: installed.deploy.environment,
      key,
      runs:
        deploy.type === "image"
          ? { image: deploy.image, type: "image" }
          : { content: deploy.content ?? "", type: deploy.type },
      ...(member.name === undefined ? {} : { name: member.name }),
      ...(installed.deploy.ports === undefined
        ? {}
        : { ports: installed.deploy.ports }),
      ...(installed.deploy.ready === undefined
        ? {}
        : { ready: installed.deploy.ready }),
      volumes: installed.deploy.volumes,
      ...(installed.deploy.web === undefined
        ? {}
        : { web: installed.deploy.web }),
    })
  }
  // Ask for deployments in dependency order, even if catalog serialization
  // changed the order of the keys. Networks exist before the first deploy.
  const pending = new Map(install.apps.map((app) => [app.key, app]))
  install.apps = []
  while (pending.size) {
    const next = [...pending.values()].find((app) =>
      Object.keys(app.connect).every((key) => !pending.has(key))
    )
    if (!next)
      return { problem: "Group Apps cannot depend on each other in a circle" }
    install.apps.push(next)
    pending.delete(next.key)
  }
  return { install }
}

/**
 * The environment an App gets for the members it is connected to: each
 * variable's template filled from what reaching that member gives, and
 * from the group's answers. A value that would break out of its line is a
 * problem, since an App's environment is kept a line to a variable.
 */
export function groupConnectionEnvironment(
  app: Pick<GroupBrickApp, "connect">,
  connections: Readonly<Record<string, GroupConnection>>,
  answers: Readonly<Record<string, BrickInputValue>>
): { environment: Record<string, string> } | { problem: string } {
  const environment: Record<string, string> = {}
  for (const [target, variables] of Object.entries(app.connect)) {
    const connection = connections[target]
    if (!connection) return { problem: `${target} wasn't made` }
    for (const [name, template] of Object.entries(variables)) {
      const value = fillBrickTemplate(template, (reference) =>
        Object.hasOwn(connection, reference)
          ? connection[reference as keyof GroupConnection]
          : Object.hasOwn(answers, reference)
            ? String(answers[reference])
            : undefined
      )
      if (/[\r\n]/u.test(value)) {
        return { problem: `${name} can't hold a line break` }
      }
      environment[name] = value
    }
  }
  return { environment }
}

/** Resolve peer names on creation and revision from the actual group IDs.
 * A Relay maps these IDs to networks in its own resource namespace. */
export function connectedGroupApp(
  app: GroupBrickApp,
  apps: ReadonlyArray<GroupBrickApp>,
  ids: ReadonlyMap<string, string>,
  databases: Readonly<Record<string, GroupConnection>>,
  answers: Readonly<Record<string, BrickInputValue>>
) {
  const connections = { ...databases }
  const peers: string[] = []
  for (const key of Object.keys(app.connect)) {
    const id = ids.get(key)
    const endpoint = apps.find((other) => other.key === key)?.endpoint
    if (!id || !endpoint) continue
    const service = endpoint.service
    const host =
      service && service !== "app" ? `${service}.app-${id}` : `app-${id}`
    const port = String(endpoint.port)
    connections[key] = {
      host,
      port,
      connection: `http://${host}:${port}`,
      name: key,
      username: "",
      password: "",
    }
    peers.push(id)
  }
  const result = groupConnectionEnvironment(app, connections, answers)
  if ("problem" in result) return result
  return {
    peers,
    runs: app.runs,
    environment: { ...app.environment, ...result.environment },
  }
}
