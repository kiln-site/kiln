import { z } from "zod"

export const databaseEngineSchema = z.enum([
  "mysql",
  "mariadb",
  "postgres",
  "redis",
  "valkey",
])
export type DatabaseEngine = z.infer<typeof databaseEngineSchema>

export function databaseEngineSupportsLogicalBackups(
  engine: DatabaseEngine
): boolean {
  return engine === "mysql" || engine === "mariadb" || engine === "postgres"
}

/**
 * Why a database's final backup can't be taken, or null when nothing known
 * of it says so. A final backup is a live dump: its engine has to have dumps
 * and the database has to be running. `state` is what its Relay holds of it:
 * `missing`, `provisioning` while it is set up, or its observed state; null
 * where that isn't known, which only the backup itself can then refuse.
 */
export function databaseFinalBackupProblem(
  engine: DatabaseEngine,
  state: string | null
): string | null {
  if (!databaseEngineSupportsLogicalBackups(engine)) {
    return `A ${engine} database has no dump to back up`
  }
  switch (state) {
    case null:
    case "running":
      return null
    case "missing":
      return "Its Relay has nothing of this database left to back up"
    case "provisioning":
      return "This database hasn't finished being set up, so it has nothing to back up"
    default:
      return "A final backup is a live dump, and this database isn't running"
  }
}

// SQL engines whose tables the database viewer can browse and edit.
export function databaseEngineSupportsBrowsing(
  engine: DatabaseEngine
): engine is "mariadb" | "mysql" | "postgres" {
  return engine === "mysql" || engine === "mariadb" || engine === "postgres"
}
