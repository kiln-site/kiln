import type { DatabaseEngine } from "@workspace/contracts"
import type { InstalledLink } from "@/lib/shared-values"

/**
 * The variables that connect an App to a database, as KEY=VALUE lines for
 * its environment. Redis and Valkey have no named databases.
 */
export function appDatabaseEnvironment(credential: {
  databaseId: string
  databaseName: string
  engine: DatabaseEngine
  internalPort: number
  password: string
  username: string
}) {
  const { databaseId, databaseName, engine, internalPort, password, username } =
    credential
  const entries: Array<[string, InstalledLink["field"], string]> = [
    ["DB_HOST", "host", `database-${databaseId}`],
    ["DB_PORT", "port", String(internalPort)],
    ["DB_USER", "username", username],
    ["DB_PASS", "password", password],
  ]
  if (engine !== "redis" && engine !== "valkey")
    entries.push(["DB_NAME", "name", databaseName])
  return {
    environment: entries.map(([key, , value]) => `${key}=${value}\n`).join(""),
    links: entries.map(([name, field]) => ({
      name,
      field,
      sourceId: databaseId,
    })),
  }
}
