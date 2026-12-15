import { databaseEngineSupportsBrowsing } from "@workspace/contracts"

import { InvalidRequestError } from "@/effect/errors"

import { sendsCredentials } from "@/server/database-dumps.server"
import {
  authorizedDatabase,
  databaseRpc,
  requiredCredential,
  requiredRelay,
} from "@/server/managed-database-access"
import { resourceOperation } from "@/server/resource-operation.server"

// Reading a managed database's tables, and running SQL on it or editing its
// rows, as its viewer does and the CLI's `kiln database query` does.

/**
 * Running SQL or editing rows. Even with `readOnly` it takes write access:
 * arbitrary SQL can leave a read-only transaction.
 */
export const changeDatabaseData = resourceOperation({
  kind: "database",
  id: (input: {
    databaseId: string
    readOnly?: boolean
    relayId: string
    request: unknown
  }) => input.databaseId,
  name: "database.data.write",
  lock: "shared",
  alsoLocks: sendsCredentials,
  doing: "Changing this database's data",
  permission: () => "database.data.write",
  run: (_user, data, subject) =>
    managedDatabaseDataRequest(subject, data, "database.data.write", {
      ...(data.readOnly !== undefined && { readOnly: data.readOnly }),
      request: data.request,
    }),
})

/** Reading a database's tables, for someone who may browse them. */
export async function readDatabaseData(
  data: { databaseId: string; relayId: string },
  payload: { request: unknown }
): Promise<unknown> {
  const { user } = await authorizedDatabase(data, "database.data.read")
  return managedDatabaseDataRequest(
    user.id,
    data,
    "database.data.read",
    payload
  )
}

async function managedDatabaseDataRequest(
  subject: string,
  data: { databaseId: string; relayId: string },
  permission: "database.data.read" | "database.data.write",
  payload: { readOnly?: boolean; request: unknown }
): Promise<unknown> {
  const relay = await requiredRelay(data.relayId)
  const credential = await requiredCredential(data.relayId, data.databaseId)
  if (!databaseEngineSupportsBrowsing(credential.engine)) {
    throw new InvalidRequestError({
      message:
        "Only MySQL, MariaDB and PostgreSQL databases can be browsed or queried as tables",
    })
  }
  return databaseRpc(
    relay,
    permission,
    {
      ...payload,
      databaseId: data.databaseId,
      password: credential.password,
      username: credential.username,
    },
    // The Relay stops database work after 25s; leave room for its reply.
    30_000,
    subject
  )
}
