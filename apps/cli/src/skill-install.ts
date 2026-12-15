import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, relative, resolve, toNamespacedPath } from "node:path"

import { Effect, Option, Schema } from "effect"

import { commandError, systemCode } from "./errors.js"
import { type SkillBundle, skillDigest } from "./skill-bundle.js"

type SkillState = "missing" | "current" | "outdated" | "modified" | "unmanaged"
type SkillLink = {
  path: string
  state: "missing" | "linked" | "unmanaged"
}
export interface SkillResult {
  scope: "global" | "project"
  path: string
  state: SkillState
  installedVersion: string | null
  version: string
  changed: boolean
  dryRun: boolean
  links: SkillLink[]
}

const marker = ".kiln-skill.json"
const decodeMarker = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.String.check(Schema.isPattern(/^[0-9A-Za-z.-]{1,80}$/u)),
      digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    })
  ),
  { onExcessProperty: "error" }
)

function io<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({
    try: operation,
    catch: (cause) =>
      commandError({
        cause,
        code: "skill_unavailable",
        message:
          "Could not access the skill or its links. Check the directory permissions and run kiln skill status.",
      }),
  })
}

const entry = (path: string) =>
  io(() => lstat(path)).pipe(
    Effect.catch((error) =>
      systemCode(error) === "ENOENT"
        ? Effect.succeed(undefined)
        : Effect.fail(error)
    )
  )

// A project can contain links to other projects or even the user's home.
// Never create files through a provider directory or skills/ link.
const directParents = Effect.fnUntraced(function* (path: string) {
  for (const parent of [dirname(dirname(path)), dirname(path)]) {
    const info = yield* entry(parent)
    if (info && !info.isDirectory()) return false
  }
  return true
})

const inspectLink = Effect.fnUntraced(function* (path: string, target: string) {
  if (yield* directParents(path)) {
    const info = yield* entry(path)
    if (!info) return { path, state: "missing" } satisfies SkillLink
    if (
      info.isSymbolicLink() &&
      toNamespacedPath(
        resolve(dirname(path), yield* io(() => readlink(path)))
      ) === toNamespacedPath(target)
    )
      return { path, state: "linked" } satisfies SkillLink
  }
  return { path, state: "unmanaged" } satisfies SkillLink
})

// Include all files in the digest, even those the next version drops. Never
// follow a link or remove additional directories, including empty ones.
async function unchanged(path: string, digest: string) {
  const files: Record<string, string> = Object.create(null)
  let remaining = 4 * 1024 * 1024
  async function visit(prefix: string): Promise<boolean> {
    const children = await readdir(join(path, prefix), { withFileTypes: true })
    if (!children.length) return false
    for (const child of children) {
      const name = prefix + child.name
      if (name === marker) continue
      const file = join(path, name)
      if (child.isDirectory()) {
        if (!(await visit(name + "/"))) return false
      } else {
        if (!child.isFile()) return false
        remaining -= (await lstat(file)).size
        if (remaining < 0) return false
        files[name] = await readFile(file, "utf8")
      }
    }
    return true
  }
  return (await visit("")) && skillDigest(files) === digest
}

const inspect = Effect.fnUntraced(function* (
  path: string,
  bundle: SkillBundle
) {
  const unmanaged = { state: "unmanaged", installedVersion: null } as const
  if (!(yield* directParents(path))) return unmanaged
  const info = yield* entry(path)
  if (!info) return { state: "missing", installedVersion: null } as const
  if (!info.isDirectory()) return unmanaged
  const receipt = join(path, marker)
  const meta = yield* entry(receipt)
  if (!meta?.isFile() || meta.size > 1024) return unmanaged
  const parsed = decodeMarker(yield* io(() => readFile(receipt, "utf8")))
  if (Option.isNone(parsed)) return unmanaged
  const { version, digest } = parsed.value
  const state: SkillState = !(yield* io(() => unchanged(path, digest)))
    ? "modified"
    : version === bundle.version && digest === bundle.digest
      ? "current"
      : "outdated"
  return { state, installedVersion: version } as const
})

// Stage on the same volume, then publish the whole directory. Only remove
// the previous copy once the new one is in place. Even if rollback fails,
// cleanup can never remove the original.
const publish = Effect.fnUntraced(function* (
  path: string,
  bundle: SkillBundle,
  replace: boolean
) {
  const parent = dirname(path)
  yield* io(() => mkdir(parent, { recursive: true }))
  yield* Effect.acquireUseRelease(
    io(() => mkdtemp(join(parent, ".kiln-cli-"))),
    (staging) =>
      Effect.gen(function* () {
        const next = join(staging, "next")
        const previous = join(staging, "previous")
        yield* io(async () => {
          await mkdir(next)
          for (const [name, content] of Object.entries(bundle.files)) {
            const file = join(next, name)
            await mkdir(dirname(file), { recursive: true })
            await writeFile(file, content, { flag: "wx" })
          }
          const { version, digest } = bundle
          await writeFile(
            join(next, marker),
            JSON.stringify({ version, digest }) + "\n",
            { flag: "wx" }
          )
        })
        if (!replace) return yield* io(() => rename(next, path))

        yield* io(() => rename(path, previous))
        // Check the exact directory we are about to discard. An editor or
        // another installer could have changed it during staging.
        yield* inspect(previous, bundle).pipe(
          Effect.filterOrFail(
            (snapshot) => snapshot.state === "outdated",
            () =>
              commandError({
                code: "skill_changed",
                message:
                  "The skill changed during the update. Check its status and retry.",
              })
          ),
          Effect.andThen(io(() => rename(next, path))),
          Effect.catch((error) =>
            io(() => rename(previous, path)).pipe(
              Effect.mapError(() =>
                commandError({
                  code: "skill_recovery",
                  message: `Could not restore the old skill. It is saved at ${previous}.`,
                })
              ),
              Effect.andThen(Effect.fail(error))
            )
          )
        )
        yield* io(() => rm(previous, { recursive: true })).pipe(Effect.ignore)
      }),
    (staging) =>
      io(async () => {
        await rm(join(staging, "next"), { recursive: true, force: true })
        await rmdir(staging)
      }).pipe(Effect.ignore)
  ).pipe(Effect.uninterruptible)
})

export const manageSkill = Effect.fn("cli.manageSkill")(function* (
  action: "status" | "install" | "update",
  { global, dryRun }: { global: boolean; dryRun: boolean },
  bundle: SkillBundle
) {
  const root = global ? resolve(homedir()) : process.cwd()
  const skill = (provider: string) => join(root, provider, "skills", "kiln-cli")
  const path = skill(".agents")
  const local = yield* inspect(path, bundle)
  const providers = [".claude"]
  if (global && (yield* entry(join(root, ".codex")))) providers.push(".codex")
  if (yield* entry(join(root, ".cursor"))) providers.push(".cursor")
  const links: SkillLink[] = yield* Effect.forEach(providers, (p) =>
    inspectLink(skill(p), path)
  )
  const result: SkillResult = {
    scope: global ? "global" : "project",
    path,
    version: bundle.version,
    dryRun,
    changed: false,
    links,
    ...local,
  }
  if (action === "status" || dryRun) return result
  const scope = global ? " --global" : ""
  if (local.state === "modified")
    return yield* commandError({
      code: "skill_conflict",
      message: "The local skill has edits. Kiln left it unchanged.",
      hint: `Back up your changes, move ${path} elsewhere, then run \`kiln skill install${scope}\`.`,
    })
  if (local.state === "unmanaged")
    return yield* commandError({
      code: "skill_conflict",
      message: "Another tool installed this skill, so Kiln left it unchanged.",
      hint: `Remove it with that tool, such as \`npx skills remove kiln-cli${scope}\`, or move ${path} elsewhere. Then run \`kiln skill install${scope}\`.`,
    })
  if (action === "update" && local.state === "missing")
    return yield* commandError({
      code: "skill_missing",
      message: `No skill is installed here. Run \`kiln skill install${scope}\`.`,
    })
  if (local.state !== "current") {
    yield* publish(path, bundle, local.state === "outdated")
    result.changed = true
    result.state = "current"
    result.installedVersion = bundle.version
  }
  for (const link of links) {
    if (link.state !== "missing") continue
    const parent = dirname(link.path)
    yield* io(async () => {
      await mkdir(parent, { recursive: true })
      if (process.platform === "win32")
        await symlink(path, link.path, "junction")
      else await symlink(relative(parent, path), link.path, "dir")
    }).pipe(
      Effect.mapError((cause) =>
        commandError({
          cause,
          code: "skill_link_failed",
          message:
            "The skill is installed, but Kiln could not create all its links.",
          hint: `Check the directory permissions and run \`kiln skill install${scope}\` again.`,
        })
      )
    )
    link.state = "linked"
    result.changed = true
  }
  return result
})
