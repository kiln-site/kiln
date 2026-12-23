import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, vi } from "vite-plus/test"

import { CliInstallation, updateCliEffect } from "./update.js"

const repository = "https://github.com/example/panel"
// The downloaded "binary" is a script so the real `--version` check runs.
const binary = (version: string, prelude = "") =>
  Buffer.from(`#!/bin/sh\n${prelude}echo 'kiln ${version}'\n`)
const sha256 = (bytes: Buffer) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`

function release(bytes = binary("1.1.0"), asset = "kiln-v1.1.0-linux-x64") {
  return {
    tag_name: "v1.1.0",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: asset,
        state: "uploaded",
        size: bytes.length,
        digest: sha256(bytes),
        browser_download_url: `${repository}/releases/download/v1.1.0/${asset}`,
      },
    ],
  }
}

// Fakes GitHub at the network boundary: the release's metadata, then its asset.
function stubGitHub(metadata: unknown, download: Buffer) {
  vi.stubGlobal("fetch", async (url: string | URL) =>
    String(url).startsWith("https://api.github.com/")
      ? Response.json(metadata)
      : new Response(new Uint8Array(download))
  )
}

async function fixture(
  run: (directory: string, target: string) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), "kiln-update-test-"))
  const target = join(directory, "kiln")
  await writeFile(target, "old binary", { mode: 0o755 })
  try {
    await run(directory, target)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const update = (executablePath: string, platform: NodeJS.Platform) =>
  Effect.runPromise(
    updateCliEffect().pipe(
      Effect.provideService(CliInstallation, {
        arch: "x64",
        currentVersion: "1.0.0",
        executablePath,
        platform,
        repository,
        standalone: true,
      }),
      Effect.flip
    )
  )

describe("CLI GitHub updates", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("leaves the installation untouched for foreign or corrupt downloads", async () => {
    const codes = {
      foreign: "cli_update_failed",
      digest: "cli_update_download_failed",
      version: "cli_update_failed",
    }
    for (const kind of ["foreign", "digest", "version"] as const) {
      await fixture(async (directory, target) => {
        const wrongVersion = binary("9.9.9")
        const metadata = kind === "version" ? release(wrongVersion) : release()
        if (kind === "foreign")
          metadata.assets[0]!.browser_download_url =
            "https://github.com/other/repo/asset"
        if (kind === "digest")
          metadata.assets[0]!.digest = `sha256:${"0".repeat(64)}`
        stubGitHub(
          metadata,
          kind === "version" ? wrongVersion : binary("1.1.0")
        )

        const error = await update(target, "linux")

        assert.equal(error.code, codes[kind], kind)
        assert.equal(await readFile(target, "utf8"), "old binary", kind)
        assert.deepEqual(await readdir(directory), ["kiln"], kind)
      })
    }
  })

  it("rolls back the Windows executable if the replacement cannot be moved", async () => {
    await fixture(async (directory, target) => {
      // The staged binary passes verification and then removes itself, so the
      // final Windows rename fails after the running image was moved aside.
      const bytes = binary("1.1.0", 'rm -- "$0"\n')
      stubGitHub(release(bytes, "kiln-v1.1.0-windows-x64.exe"), bytes)

      const error = await update(target, "win32")

      assert.equal(error.code, "cli_update_failed")
      assert.equal(await readFile(target, "utf8"), "old binary")
      assert.deepEqual(await readdir(directory), ["kiln"])
    })
  })
})
