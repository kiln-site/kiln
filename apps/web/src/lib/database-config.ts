import type { Redacted } from "effect"

import { hearthSettings, readHearthSetting } from "@/lib/settings"

export interface DatabaseConnectionConfig {
  database: string
  host: string
  password: Redacted.Redacted<string>
  port: number
  user: string
}

export function databaseConnectionConfig(): DatabaseConnectionConfig {
  return readHearthSetting(hearthSettings.database)
}

export function databaseTablePrefix(): string {
  return readHearthSetting(hearthSettings.databaseTablePrefix)
}

export function databaseTableName(baseName: string): string {
  return `${databaseTablePrefix()}${databaseIdentifier("table name", baseName)}`
}

export function databaseTable(baseName: string): string {
  return `\`${databaseTableName(baseName)}\``
}

function databaseIdentifier(label: string, value: string): string {
  if (!/^[A-Za-z0-9_$]+$/u.test(value)) {
    throw new Error(`${label} contains unsupported characters`)
  }
  return value
}
