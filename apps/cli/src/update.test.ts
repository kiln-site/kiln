import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Fiber } from "effect"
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

function release(
  version = "1.1.0",
  bytes = binary(version),
  asset = `kiln-v${version}-linux-x64`
) {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: version.includes("nightly"),
    assets: [
      {
        name: asset,
        state: "uploaded",
        size: bytes.length,
        digest: sha256(bytes),
        browser_download_url: `${repository}/releases/download/v${version}/${asset}`,
      },
    ],
  }
}

const commit = "a".repeat(40)
const buildUrl = `${repository}/actions/runs/1`

// Fakes GitHub at the network boundary: release metadata, a release's
// commit and its build, then the asset.
function stubGitHub(
  metadata: unknown,
  download: (init?: RequestInit) => Response | Promise<Response>,
  build: { status: string; conclusion: string | null } = {
    status: "completed",
    conclusion: "success",
  }
) {
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const path = String(url)
    if (!path.startsWith("https://api.github.com/")) return download(init)
    if (path.includes("/commits/")) return new Response(commit)
    if (
      path.includes(
        `/actions/workflows/nightly-release.yml/runs?head_sha=${commit}`
      )
    )
      return Response.json({
        workflow_runs: [{ html_url: buildUrl, ...build }],
      })
    return Response.json(metadata)
  })
}

const nightly = (stamp: string) => `0.1.0-nightly.${stamp}`
// Released, but without a CLI binary for any platform.
const withoutCli = (version: string) => ({ ...release(version), assets: [] })
// Released, with its CLI binary's upload unfinished or failed.
const uploadingCli = (version: string) => {
  const metadata = release(version)
  metadata.assets[0]!.state = "starter"
  metadata.assets[0]!.size = 0
  return metadata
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

function update(
  executablePath: string,
  overrides: Partial<Context.Service.Shape<typeof CliInstallation>> = {}
) {
  return updateCliEffect().pipe(
    Effect.provideService(CliInstallation, {
      arch: "x64",
      currentVersion: "1.0.0",
      executablePath,
      platform: "linux",
      repository,
      standalone: true,
      ...overrides,
    })
  )
}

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
        const metadata =
          kind === "version" ? release("1.1.0", wrongVersion) : release()
        if (kind === "foreign")
          metadata.assets[0]!.browser_download_url =
            "https://github.com/other/repo/asset"
        if (kind === "digest")
          metadata.assets[0]!.digest = `sha256:${"0".repeat(64)}`
        stubGitHub(metadata, () =>
          kind === "version"
            ? new Response(wrongVersion)
            : new Response(binary("1.1.0"))
        )

        const error = await Effect.runPromise(update(target).pipe(Effect.flip))

        assert.equal(error.code, codes[kind], kind)
        assert.equal(await readFile(target, "utf8"), "old binary", kind)
        assert.deepEqual(await readdir(directory), ["kiln"], kind)
      })
    }
  })

  it("installs the newest release with this platform's CLI, naming the one passed over", async () => {
    await fixture(async (_directory, target) => {
      const older = nightly("20260102.000000")
      const newest = nightly("20260103.000000")
      stubGitHub(
        [uploadingCli(newest), release(older)],
        () => new Response(binary(older)),
        { status: "completed", conclusion: "failure" }
      )

      const result = await Effect.runPromise(
        update(target, { currentVersion: nightly("20260101.000000") })
      )

      assert.deepEqual(result, {
        updated: true,
        version: older,
        missing: {
          version: newest,
          platform: "linux-x64",
          build: "failed",
          url: buildUrl,
        },
      })
      assert.equal(await readFile(target, "utf8"), binary(older).toString())
    })
  })

  it("says a newer release's CLI is still building when none has one yet", async () => {
    await fixture(async (directory, target) => {
      const current = nightly("20260102.000000")
      stubGitHub(
        [withoutCli(nightly("20260103.000000")), release(current)],
        () => new Response(binary(current)),
        { status: "in_progress", conclusion: null }
      )

      const error = await Effect.runPromise(
        update(target, { currentVersion: current }).pipe(Effect.flip)
      )

      assert.equal(error.code, "cli_update_unavailable")
      assert.equal(error.retryable, true)
      assert.include(error.hint, buildUrl)
      assert.equal(await readFile(target, "utf8"), "old binary")
      assert.deepEqual(await readdir(directory), ["kiln"])
    })
  })

  it("cancels a partial download without replacing the executable", async () => {
    await fixture(async (directory, target) => {
      let markDownloading: () => void = () => undefined
      const downloading = new Promise<void>((resolve) => {
        markDownloading = resolve
      })
      stubGitHub(release(), (init) => {
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              init?.signal?.addEventListener(
                "abort",
                () => controller.error(init.signal?.reason),
                { once: true }
              )
            },
            pull(controller) {
              controller.enqueue(binary("1.1.0").subarray(0, 1))
              markDownloading()
              return new Promise<void>(() => {})
            },
          },
          { highWaterMark: 0 }
        )
        return new Response(body)
      })

      const fiber = Effect.runFork(update(target))
      await downloading
      await Effect.runPromise(Fiber.interrupt(fiber))

      assert.equal(await readFile(target, "utf8"), "old binary")
      assert.deepEqual(await readdir(directory), ["kiln"])
    })
  })

  it("rolls back the Windows executable if the replacement cannot be moved", async () => {
    await fixture(async (directory, target) => {
      // The staged binary passes verification and then removes itself, so the
      // final Windows rename fails after the running image was moved aside.
      const bytes = binary("1.1.0", 'rm -- "$0"\n')
      stubGitHub(
        release("1.1.0", bytes, "kiln-v1.1.0-windows-x64.exe"),
        () => new Response(bytes)
      )

      const error = await Effect.runPromise(
        update(target, { platform: "win32" }).pipe(Effect.flip)
      )

      assert.equal(error.code, "cli_update_failed")
      assert.equal(await readFile(target, "utf8"), "old binary")
      assert.deepEqual(await readdir(directory), ["kiln"])
    })
  })
})
