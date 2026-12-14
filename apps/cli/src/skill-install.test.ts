import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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

  it("previews without writing, then switches all linked readers to the new bundle", async () => {
    await Effect.runPromise(
      manageSkill("install", { ...options, dryRun: true }, first)
    )
    assert.deepEqual(await readdir(home), [])
    await mkdir(join(home, ".cursor"))
    const installed = await Effect.runPromise(
      manageSkill("install", options, first)
    )
    assert.equal(
      await readFile(join(installed.path, "SKILL.md"), "utf8"),
      "first"
    )
    const before = await Effect.runPromise(manageSkill("status", options, next))
    assert.equal(before.state, "outdated")
    await Effect.runPromise(manageSkill("update", options, next))
    for (const root of [".agents", ".claude", ".cursor"]) {
      const skill = join(home, root, "skills", "kiln-cli")
      assert.equal(await readFile(join(skill, "SKILL.md"), "utf8"), "next")
      assert.deepEqual(await readdir(join(skill, "references")), ["new.md"])
    }
    const again = await Effect.runPromise(manageSkill("install", options, next))
    assert.equal(again.changed, false)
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

  it("refuses an ancestor link that redirects the installation", async () => {
    const outside = join(home, "elsewhere")
    await mkdir(outside)
    await symlink(outside, join(home, ".agents"), "junction")
    await Effect.runPromise(
      manageSkill("install", options, first).pipe(Effect.flip)
    )
    assert.deepEqual(await readdir(outside), [])
  })

  it("preserves a replacement link even if its contents match the last installation", async () => {
    const { path } = await Effect.runPromise(
      manageSkill("install", options, first)
    )
    const references = join(path, "references")
    const outside = join(home, "custom")
    await mkdir(outside)
    await writeFile(join(outside, "old.md"), "old")
    await rm(references, { recursive: true })
    await symlink(outside, references, "junction")
    const before = await readlink(references)
    await Effect.runPromise(
      manageSkill("update", options, next).pipe(Effect.flip)
    )
    assert.equal(await readlink(references), before)
    assert.equal(await readFile(join(outside, "old.md"), "utf8"), "old")
  })
})
