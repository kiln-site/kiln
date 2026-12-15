import { useQuery } from "@tanstack/react-query"

import { appConfigQueryOptions } from "@/lib/query-options"

type AppConfigData = Awaited<
  ReturnType<NonNullable<ReturnType<typeof appConfigQueryOptions>["queryFn"]>>
>

/**
 * What the Kiln file an App follows set, which Hearth refuses to change by
 * hand: those settings are changed in its repository.
 */
export interface AppHeld {
  /** What holds them, as it's named: the Kiln file's path. */
  by: string
  /** The names of the variables it set. */
  environment: ReadonlyArray<string>
  /** Which of the start command and health check it set. */
  holds: ReadonlyArray<"command" | "healthcheck">
  /** The limits it sets by service, `""` being a lone container. */
  limits: Readonly<Record<string, ReadonlyArray<"cpu" | "memory">>>
  /** What it mounted, each as its service and path (`:/data`). */
  mounts: ReadonlyArray<string>
  /** The ports of its container it publishes, each as `25/tcp`. */
  ports: ReadonlyArray<string>
  /** Whether it names the App's primary address. */
  primary: boolean
}

export function appHeld({ kilnFile }: Pick<AppConfigData, "kilnFile">) {
  if (!kilnFile) return null
  const held: AppHeld = {
    by: kilnFile.path,
    environment: kilnFile.environment,
    holds: kilnFile.holds,
    limits: kilnFile.limits,
    mounts: kilnFile.mounts,
    ports: kilnFile.ports,
    primary: kilnFile.primary,
  }
  return held
}

/**
 * What an App's Kiln file holds, from its cached config: null for an App
 * that follows none. The same object until what's held changes, so
 * whatever reads it renders again only then.
 */
export function useAppHeld(app: { id: string; relayId: string }) {
  const { data = null } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    select: appHeld,
  })
  return data
}
