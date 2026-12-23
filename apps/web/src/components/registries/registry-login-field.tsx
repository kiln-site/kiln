import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import {
  imageRegistry,
  registryLabel,
} from "@workspace/contracts/registry-logins"
import { KeyRound, Plus, X } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"

import { canManageApps } from "@/lib/destination-access"
import {
  accessCapabilitiesQueryOptions,
  registryLoginsQueryOptions,
} from "@/lib/query-options"
import {
  loginOnRelay,
  type AppRegistryLoginView,
  type RegistryLoginView,
} from "@/lib/registry-logins"

const RegistryLoginDialog = React.lazy(() =>
  import("@/components/registries/registry-login-dialogs").then((module) => ({
    default: module.RegistryLoginDialog,
  }))
)

const noLogins: ReadonlyArray<RegistryLoginView> = []
const noneUsed: ReadonlyArray<AppRegistryLoginView> = []

// The registry of an image just typed, to suggest a login for. A private
// image on Docker Hub names its account, so one without a slash is public,
// or another registry's still being typed.
const typedRegistry = (image: string) =>
  image.includes("/") ? imageRegistry(image) : null

/**
 * Which registry logins an App is to use: those it uses, and the one that
 * matches an image just typed, until someone picks for themselves. Two for
 * the same registry are theirs to choose between.
 */
export function useRegistryLoginPicks({
  relayId,
  saved,
  typedImage,
}: {
  relayId: string
  /** Those a saved App uses, once they're known. */
  saved?: ReadonlyArray<AppRegistryLoginView> | undefined
  /** The image typed, to suggest a login for, or nothing. */
  typedImage: string
}) {
  const used = saved ?? noneUsed
  const { data = noLogins } = useQuery(registryLoginsQueryOptions())
  const [picked, pick] = React.useState<ReadonlyArray<string> | null>(null)
  const available = React.useMemo(
    () => data.filter((login) => loginOnRelay(login, relayId)),
    [data, relayId]
  )
  // Those it uses show before the rest have loaded.
  const known = React.useMemo(() => {
    const byId = new Map<string, AppRegistryLoginView>()
    for (const login of [...used, ...available]) byId.set(login.id, login)
    return byId
  }, [available, used])
  const registry = typedRegistry(typedImage)
  const suggested = available.filter((login) => login.registry === registry)
  const usedIds = used.map((login) => login.id)
  const ids =
    picked ??
    (suggested.length === 1 &&
    !used.some((login) => login.registry === registry)
      ? [...usedIds, suggested[0]!.id]
      : usedIds)
  // The last one picked for a registry takes the place of any before it.
  const byRegistry = new Map<string, AppRegistryLoginView>()
  for (const id of ids) {
    const login = known.get(id)
    if (login) byRegistry.set(login.registry, login)
  }
  const chosen = [...byRegistry.values()]
  return {
    available,
    changed:
      saved !== undefined &&
      (chosen.length !== used.length ||
        chosen.some((login) => !usedIds.includes(login.id))),
    chosen,
    ids: chosen.map((login) => login.id),
    pick,
  }
}

export type RegistryLoginPicks = ReturnType<typeof useRegistryLoginPicks>

/** The registry logins an App pulls its images with, one for a registry. */
export function RegistryLoginField({
  disabled = false,
  image,
  labelClassName = "mb-1.5 block text-xs font-medium text-muted-foreground",
  picks,
  relayId,
}: {
  disabled?: boolean
  /** The image it deploys, whose registry a new login opens on. */
  image: string
  labelClassName?: string
  picks: RegistryLoginPicks
  relayId: string
}) {
  const { available, chosen, ids, pick } = picks
  const [adding, setAdding] = React.useState(false)
  const { data: canAdd = false } = useQuery({
    ...accessCapabilitiesQueryOptions(),
    select: (capabilities) => canManageApps(capabilities, relayId),
  })
  const others = available.filter((login) => !ids.includes(login.id))
  if (chosen.length === 0 && others.length === 0 && !canAdd) return null
  const add = (id: string) => pick([...ids, id])
  return (
    <div className="min-w-0" role="group" aria-label="Registry logins">
      <span className={labelClassName}>Registry logins</span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {chosen.map((login) => (
          <span
            key={login.id}
            className="inline-flex h-8 max-w-full min-w-0 items-center gap-2 rounded-md border bg-muted/30 pl-2.5 text-xs"
          >
            <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">
              {login.name}{" "}
              <span className="text-muted-foreground">
                · {registryLabel(login.registry)}
              </span>
            </span>
            <Button
              aria-label={`Stop using ${login.name}`}
              className="text-muted-foreground"
              disabled={disabled}
              size="icon-sm"
              type="button"
              variant="ghost"
              onClick={() => pick(ids.filter((id) => id !== login.id))}
            >
              <X />
            </Button>
          </span>
        ))}
        {others.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                disabled={disabled}
                size="sm"
                type="button"
                variant="outline"
              >
                <Plus /> Use a login
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72">
              {others.map((login) => (
                <DropdownMenuItem key={login.id} onSelect={() => add(login.id)}>
                  <KeyRound />
                  <span className="min-w-0 flex-1 truncate">{login.name}</span>
                  <span className="truncate text-muted-foreground">
                    {registryLabel(login.registry)}
                  </span>
                </DropdownMenuItem>
              ))}
              {canAdd ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setAdding(true)}>
                    <Plus /> New login
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : canAdd ? (
          <Button
            disabled={disabled}
            size="sm"
            type="button"
            variant="outline"
            onClick={() => setAdding(true)}
          >
            <Plus /> New login
          </Button>
        ) : null}
      </div>
      <p className="type-meta mt-1.5 text-muted-foreground">
        For private images. One for each registry.
      </p>
      {adding ? (
        <React.Suspense fallback={null}>
          <RegistryLoginDialog
            image={image}
            relayId={relayId}
            onClose={() => setAdding(false)}
            onSaved={add}
          />
        </React.Suspense>
      ) : null}
    </div>
  )
}
