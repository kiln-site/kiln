/** Whose backups someone sees: everyone's, or those their grants cover. */
export interface BackupReader {
  /** Where they may read backups of game servers, databases, and Kiln volumes. */
  readonly allowedScopes: ReadonlyArray<{
    relayId: string
    resourceType: "relay" | "instance" | "database"
    resourceId: string
  }>
  /**
   * Where they may read Apps, whose folders' and own volumes' backups
   * follow them: every App on a Relay, when `appId` is null.
   */
  readonly appScopes: ReadonlyArray<{ appId: string | null; relayId: string }>
  readonly isAdmin: boolean
}

// Backups that follow an App: those of volumes its Compose
// project owns, whose IDs are `<App ID>/<key>`.
const appBackupSql = `(backup.target_kind = 'app'
  OR (backup.target_kind = 'volume' AND backup.target_id LIKE '%/%'))`

/** The condition a `backup` row meets when its reader may see it. */
export function visibleBackupsSql(reader: BackupReader): {
  readonly sql: string
  readonly values: ReadonlyArray<string>
} {
  if (reader.isAdmin) return { sql: "TRUE", values: [] }
  const values: Array<string> = []
  const relayScopes = new Set(
    reader.allowedScopes.flatMap((scope) =>
      scope.resourceType === "relay" ? [scope.relayId] : []
    )
  )
  const scopeClauses: Array<string> = []
  const seen = new Set<string>()
  for (const scope of reader.allowedScopes) {
    if (scope.resourceType !== "relay" && relayScopes.has(scope.relayId))
      continue
    const key = JSON.stringify([
      scope.relayId,
      scope.resourceType,
      scope.resourceId,
    ])
    if (seen.has(key)) continue
    seen.add(key)
    if (scope.resourceType === "relay") {
      // An App's backups follow the App, not the Relay's backup grants.
      scopeClauses.push(`(backup.relay_id = ? AND NOT ${appBackupSql})`)
      values.push(scope.relayId)
    } else {
      scopeClauses.push(
        "(backup.relay_id = ? AND backup.target_kind = ? AND backup.target_id = ?)"
      )
      values.push(scope.relayId, scope.resourceType, scope.resourceId)
    }
  }
  const appRelays = new Set(
    reader.appScopes.flatMap((scope) =>
      scope.appId === null ? [scope.relayId] : []
    )
  )
  for (const scope of reader.appScopes) {
    if (scope.appId === null) {
      scopeClauses.push(`(backup.relay_id = ? AND ${appBackupSql})`)
      values.push(scope.relayId)
    } else if (!appRelays.has(scope.relayId)) {
      scopeClauses.push(`(backup.relay_id = ? AND (
            (backup.target_kind = 'app' AND backup.target_id = ?)
            OR (backup.target_kind = 'volume' AND backup.target_id LIKE ?)))`)
      values.push(scope.relayId, scope.appId, `${scope.appId}/%`)
    }
  }
  if (scopeClauses.length === 0) return { sql: "FALSE", values: [] }
  return {
    sql: `(backup.target_kind <> 'platform' AND (${scopeClauses.join(" OR ")}))`,
    values,
  }
}
