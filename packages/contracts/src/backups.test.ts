import { describe, expect, it } from "vite-plus/test"

import {
  backupRepositoryPassword,
  backupRepositoryRoot,
} from "./backup-passwords.js"
import {
  backupArchiveManifestSchema,
  omitBackupSecrets,
  redactBackupTaskInput,
  redactRelayBackupTask,
  relayBackupTaskReportSchema,
  relayBackupTaskSchema,
  resticRepositoryFileSchema,
} from "./backups.js"

const backupId = "11111111-1111-4111-8111-111111111111"
const taskId = "22222222-2222-4222-8222-222222222222"
const target = { id: "instance-one", kind: "instance" as const }

describe("what a released Kiln already wrote", () => {
  it("is still read: a v1 archive manifest", () => {
    expect(
      backupArchiveManifestSchema.safeParse({
        artifactKind: "archive",
        backupId,
        createdAt: "2026-08-20T12:00:00.000Z",
        formatVersion: 1,
        mode: "full",
        target,
      }).success
    ).toBe(true)
  })

  // Repositories are opened with it long after the release that made them.
  it("is still opened: a repository, by its password from a recovery code", async () => {
    const root = await backupRepositoryRoot("recovery-key")
    expect(root).toBe("WuBtUDO3AItiiOjG5sVqSPeYfoBi7p5ikBA3UeoN-yY")
    expect(
      await backupRepositoryPassword(
        root,
        "66666666-6666-4666-8666-666666666666"
      )
    ).toBe("XroQw3Iybv5QFY-Oqkt35R8elTdSsAT_rFJgwxSs46U")
  })
})

describe("Relay backup task inputs", () => {
  it("lets a Relay name only the files restic keeps in a repository", () => {
    const pack = "ab".repeat(32)
    for (const file of ["config", `data/${pack}`, `locks/${pack}`]) {
      expect(resticRepositoryFileSchema.safeParse(file).success).toBe(true)
    }
    for (const file of [
      "",
      "../config",
      "config/",
      "data/",
      "data/..",
      `data/../${pack}`,
      `data/${pack}/`,
      `data/${pack}\n`,
      `data/${pack.toUpperCase()}`,
      `other/${pack}`,
      `/data/${pack}`,
    ]) {
      expect(resticRepositoryFileSchema.safeParse(file).success).toBe(false)
    }
  })

  it("strips repository passwords from restic task input", () => {
    const redacted = redactBackupTaskInput({
      artifactKind: "restic_snapshot",
      backupId,
      destination: {
        kind: "restic",
        repository: {
          kind: "s3",
          repositoryId: "55555555-5555-4555-8555-555555555555",
        },
        repositoryPassword: "repo-secret",
      },
      exclude: [],
      kind: "create",
      maxBytes: null,
      mode: "incremental",
      reason: "manual",
      target,
      taskId,
    })

    expect(JSON.stringify(redacted)).not.toContain("repo-secret")
    expect(
      omitBackupSecrets({
        accessKeyId: "AKIAEXAMPLE",
        nested: { repositoryPassword: "secret", value: 1 },
        secretAccessKey: "s3-secret",
      })
    ).toEqual({ nested: { value: 1 } })
  })

  // A signed link is a live capability Hearth issued: the Relay uses it and
  // sends it nowhere.
  it("sends Hearth tasks without the signed links they were given", () => {
    const signed = (name: string) =>
      `https://s3.example.test/${name}?X-Amz-Signature=signed-${name}`
    const s3 = (name: string, link: "deleteUrl" | "uploadUrl") => ({
      headers: { "content-type": "application/zip" },
      kind: "s3",
      objectKey: `team/backups/${name}.zip`,
      [link]: signed(name),
    })
    const task = (input: Record<string, unknown>) =>
      relayBackupTaskSchema.parse({
        backupId,
        bytesCompleted: 0,
        bytesTotal: null,
        createdAt: 1,
        error: null,
        finishedAt: null,
        input: { backupId, target, taskId, ...input },
        inputRefreshRequired: false,
        kind: input.kind,
        result: null,
        startedAt: null,
        status: "queued",
        taskId,
        updatedAt: 1,
      })

    for (const held of [
      task({
        artifactKind: "archive",
        destination: s3("upload", "uploadUrl"),
        exclude: [],
        kind: "create",
        maxBytes: null,
        mode: "full",
        reason: "manual",
        replicas: [s3("upload-copy", "uploadUrl")],
      }),
      task({
        kind: "restore",
        source: {
          bytes: 1,
          checksumSha256: "a".repeat(64),
          downloadUrl: signed("download"),
          kind: "remote",
        },
      }),
      task({
        destination: s3("delete", "deleteUrl"),
        kind: "delete",
        replicas: [s3("delete-copy", "deleteUrl")],
      }),
    ]) {
      const sent = redactRelayBackupTask(held)
      expect(JSON.stringify(sent)).not.toMatch(/signed-|X-Amz-Signature/u)
      expect(relayBackupTaskReportSchema.parse(sent)).toMatchObject({
        input: { kind: held.kind, target },
        taskId,
      })
    }
  })
})
