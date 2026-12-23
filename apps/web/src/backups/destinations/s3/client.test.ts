import { Readable } from "node:stream"

import { NodeHttpHandler } from "@smithy/node-http-handler"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vite-plus/test"

import {
  backupObjectKey,
  isPublicS3Address,
  listS3RepositoryFolder,
} from "./client"

describe("S3 backup storage", () => {
  it("keeps an App's volume's ID one key segment, so it can't nest under another target", () => {
    const appId = "a".repeat(12)
    const key = backupObjectKey({
      artifactKind: "tar_archive",
      backupId: "abcdef01-0000-4000-8000-000000000001",
      installationId: "kiln.dev",
      objectPrefix: "team/backups",
      relayId: "relay-id",
      targetId: `${appId}/pgdata`,
      targetKind: "volume",
    })
    expect(key).toBe(
      `team/backups/kiln/kiln.dev/relay-id/volume/${appId}%2Fpgdata/abcdef01-0000-4000-8000-000000000001/backup-abcdef01.tar.gz`
    )
    // A volume named by the App's ID alone has a key of its own beside it.
    expect(
      backupObjectKey({
        artifactKind: "tar_archive",
        backupId: "abcdef01-0000-4000-8000-000000000001",
        installationId: "kiln.dev",
        objectPrefix: "team/backups",
        relayId: "relay-id",
        targetId: appId,
        targetKind: "volume",
      }).startsWith(`team/backups/kiln/kiln.dev/relay-id/volume/${appId}/`)
    ).toBe(true)
    expect(
      key.startsWith(`team/backups/kiln/kiln.dev/relay-id/volume/${appId}/`)
    ).toBe(false)
  })

  it("rejects private, local, reserved, and invalid addresses", () => {
    expect(isPublicS3Address("8.8.8.8")).toBe(true)
    expect(isPublicS3Address("2606:4700:4700::1111")).toBe(true)
    expect(isPublicS3Address("127.0.0.1")).toBe(false)
    expect(isPublicS3Address("10.0.0.1")).toBe(false)
    expect(isPublicS3Address("169.254.169.254")).toBe(false)
    expect(isPublicS3Address("::ffff:127.0.0.1")).toBe(false)
    expect(isPublicS3Address("::ffff:7f00:1")).toBe(false)
    expect(isPublicS3Address("64:ff9b::7f00:1")).toBe(false)
    expect(isPublicS3Address("not-an-address")).toBe(false)
  })
})

// A Relay takes a snapshot the list leaves out for one that's gone, and its
// backup for deleted.
describe("the files of a restic repository", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** What Hearth makes of one page a bucket answers with. */
  const list = (more: string) => {
    vi.spyOn(NodeHttpHandler.prototype, "handle").mockResolvedValue({
      response: {
        body: Readable.from([
          `<?xml version="1.0"?><ListBucketResult><Contents><Key>repo/snapshots/${"a".repeat(64)}</Key><Size>1</Size></Contents>${more}</ListBucketResult>`,
        ]),
        headers: { "content-type": "application/xml" },
        statusCode: 200,
      },
    } as unknown as Awaited<ReturnType<NodeHttpHandler["handle"]>>)
    return Effect.runPromise(
      listS3RepositoryFolder(
        {
          accessKeyId: "AKIAEXAMPLE",
          allowPrivateNetwork: true,
          bucket: "kiln-backups",
          endpoint: "https://s3.example.com",
          forcePathStyle: true,
          objectPrefix: "",
          region: "us-east-1",
          secretAccessKey: "s3-secret",
        },
        { after: undefined, folder: "snapshots", repositoryPrefix: "repo" }
      )
    )
  }

  it("aren't all listed until the bucket says so", async () => {
    const truncated = "<IsTruncated>true</IsTruncated>"
    const files = [{ name: "a".repeat(64), size: 1 }]
    await expect(
      list("<IsTruncated>false</IsTruncated>")
    ).resolves.toMatchObject({ files, next: null, status: "listed" })
    await expect(
      list(`${truncated}<NextContinuationToken>more</NextContinuationToken>`)
    ).resolves.toMatchObject({ files, next: "more", status: "listed" })
    await expect(list(truncated)).rejects.toMatchObject({
      code: "s3_list_incomplete",
    })
  })
})
