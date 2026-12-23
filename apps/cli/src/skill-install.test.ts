import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { afterEach, beforeEach, vi } from "vite-plus/test"

import { skillDigest } from "./skill-bundle.js"
import { manageSkill } from "./skill-install.js"

const bundle = (version: string, files: Record<string, string>) => ({
  version,
  files,
  digest: skillDigest(files),
})
const first = bundle("1.0.0", {
  "SKILL.md": "first",
  "references/old.md": "old",
})
const next = bundle("1.1.0", { "SKILL.md": "next", "references/new.md": "new" })
const options = { global: true, dryRun: false }

describe("local skill management", () => {
  let home: string
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "kiln-skill-"))
    vi.stubEnv("HOME", home)
    vi.stubEnv("USERPROFILE", home)
    assert.equal(homedir(), home)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })

  it("preserves local edits and extra files on both install and update", async () => {
    const { path } = await Effect.runPromise(
      manageSkill("install", options, first)
    )
    for (const name of ["local.md", "references/old.md"]) {
      const file = join(path, name)
      await writeFile(file, "local edits")
      for (const action of ["install", "update"] as const) {
        await Effect.runPromise(
          manageSkill(action, options, next).pipe(Effect.flip)
        )
        assert.equal(await readFile(file, "utf8"), "local edits")
        assert.equal(await readFile(join(path, "SKILL.md"), "utf8"), "first")
      }
      await rm(file)
    }
  })

  it("leaves other installers' directories and provider links intact", async () => {
    const foreign = join(home, "custom")
    const claude = join(home, ".claude", "skills")
    await mkdir(foreign)
    await writeFile(join(foreign, "SKILL.md"), "external")
    await mkdir(claude, { recursive: true })
    const link = join(claude, "kiln-cli")
    await symlink(foreign, link, "junction")
    const original = await readlink(link)
    const { path } = await Effect.runPromise(
      manageSkill("install", options, first)
    )
    await Effect.runPromise(manageSkill("update", options, next))
    assert.equal(await readlink(link), original)
    await rm(path, { recursive: true })
    await symlink(foreign, path, "junction")
    await Effect.runPromise(
      manageSkill("install", options, first).pipe(Effect.flip)
    )
    assert.equal(await readFile(join(path, "SKILL.md"), "utf8"), "external")
  })
})
