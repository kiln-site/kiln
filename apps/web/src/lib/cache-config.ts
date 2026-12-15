import { createHash } from "node:crypto"

import { Option } from "effect"
import type { Redacted } from "effect"

import {
  databaseConnectionConfig,
  databaseTablePrefix,
} from "./database-config"
import { hearthSettings, readHearthSetting } from "./settings"

export interface CacheConnectionConfig {
  database: number
  host: string
  namespace: string
  password: Redacted.Redacted<string> | undefined
  port: number
  tls: boolean
  username: string | undefined
}

export function cacheConnectionConfig(): CacheConnectionConfig | null {
  const configured = readHearthSetting(hearthSettings.cache)
  if (Option.isNone(configured)) return null
  const { password, username, ...cache } = configured.value
  return {
    ...cache,
    namespace: defaultCacheNamespace(),
    password: Option.getOrUndefined(password),
    username: Option.getOrUndefined(username),
  }
}

function defaultCacheNamespace(): string {
  const database = databaseConnectionConfig()
  const installation = `${database.host}:${database.port}/${database.database}/${databaseTablePrefix()}`
  const digest = createHash("sha256")
    .update(installation)
    .digest("hex")
    .slice(0, 16)
  return `kiln:hearth:v1:${digest}`
}
