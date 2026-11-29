import { useQuery } from "@tanstack/react-query"

import { appConfigQueryOptions } from "@/lib/query-options"

type AppConfigData = Awaited<
  ReturnType<NonNullable<ReturnType<typeof appConfigQueryOptions>["queryFn"]>>
>

/**
 * What the Brick an App follows holds, which Hearth refuses to change by
 * hand: a Kiln file's domains, mounted files and limits, and any Brick's
 * variables and the folders it keeps on volumes.
 */
export interface AppHeld {
  /** What holds them, as it's named: the Kiln file's path, or the Brick. */
  by: string
  /** Its web routes, each as its hostname and path. */
  domains: ReadonlyArray<string>
  /** The names of the variables it set. */
  environment: ReadonlyArray<string>
  /** The container paths of the files it mounts. */
  files: ReadonlyArray<string>
  /** The limits it sets by service, `""` being a lone container. */
  limits: Readonly<Record<string, ReadonlyArray<"cpu" | "memory">>>
  /** The container folders it keeps, each on a volume. */
  volumes: ReadonlyArray<string>
}

const noLimits: AppHeld["limits"] = {}

export function appHeld({ brick }: Pick<AppConfigData, "brick">) {
  if (!brick) return null
  const held: AppHeld = {
    by: brick.file?.path ?? brick.name,
    domains: brick.file?.domains ?? [],
    environment: brick.environment,
    files: brick.file?.files ?? [],
    limits: brick.file?.limits ?? noLimits,
    volumes: brick.volumes,
  }
  return held
}

/**
 * What an App's Brick holds, from its cached config: null for an App that
 * follows none. The same object until what's held changes, so whatever
 * reads it renders again only then.
 */
export function useAppHeld(app: { id: string; relayId: string }) {
  const { data = null } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: appHeld,
  })
  return data
}
