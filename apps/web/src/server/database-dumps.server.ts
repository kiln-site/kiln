import {
  databaseEngineSupportsLogicalBackups,
  databaseIdSchema,
  relayDatabaseImportFileSchema,
  relayIdSchema,
} from "@workspace/contracts"
import { z } from "zod"

import { partKey, resourceKey, shared } from "@/operations/lanes"
import {
  databaseRpc,
  requiredCredential,
  requiredRelay,
} from "@/server/managed-database-access"
import { resourceOperation } from "@/server/resource-operation.server"

export const databaseDumpInputSchema = z.strictObject({
  databaseId: databaseIdSchema,
  relayId: relayIdSchema,
})

// Dumps travel as files in the database's dump folder on its Relay, which
// the browser downloads and uploads as it does other files: an export
// writes one there, and an import runs the one the browser uploaded.
const DUMP_TIMEOUT_MS = 60 * 60_000

// An export, an import or a data request sends the database's password,
// which it reads once admitted. It holds the database's credentials shared,
// so a rotation waits for it and it never sends one a rotation replaced.
export const sendsCredentials = (input: {
  databaseId: string
  relayId: string
}) => [
  shared(
    partKey(
      resourceKey("database", input.relayId, input.databaseId),
      "credentials"
    )
  ),
]

export const exportDatabase = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof databaseDumpInputSchema>) => input.databaseId,
  name: "database.dump.export",
  lock: "shared",
  alsoLocks: sendsCredentials,
  doing: "Exporting this database",
  permission: () => "database.dump.export",
  run: async (_user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await dumpCredential(data)
    return z
      .object({
        fileName: z.string().min(1).max(180),
        path: z.string().min(1).max(255),
        size: z.number().int().nonnegative(),
      })
      .parse(
        await databaseRpc(
          relay,
          "database.dump.export",
          {
            databaseId: data.databaseId,
            password: credential.password,
            username: credential.username,
          },
          DUMP_TIMEOUT_MS,
          subject
        )
      )
  },
})

export const importDatabaseInputSchema = databaseDumpInputSchema.extend({
  fileName: relayDatabaseImportFileSchema,
})

// An import replaces the database's data, so it holds the whole database.
// One turned away leaves the uploaded dump in place to try again.
export const importDatabase = resourceOperation({
  kind: "database",
  id: (input: z.infer<typeof importDatabaseInputSchema>) => input.databaseId,
  name: "database.dump.import",
  lock: "whole",
  doing: "Importing into this database",
  permission: () => "database.dump.import",
  run: async (_user, data, subject) => {
    const relay = await requiredRelay(data.relayId)
    const credential = await dumpCredential(data)
    await databaseRpc(
      relay,
      "database.dump.import",
      {
        databaseId: data.databaseId,
        fileName: data.fileName,
        password: credential.password,
        username: credential.username,
      },
      DUMP_TIMEOUT_MS,
      subject
    )
    return { imported: true }
  },
})

async function dumpCredential(data: z.infer<typeof databaseDumpInputSchema>) {
  const credential = await requiredCredential(data.relayId, data.databaseId)
  if (!databaseEngineSupportsLogicalBackups(credential.engine)) {
    throw new Error(
      "This database engine does not support data import or export"
    )
  }
  return credential
}
