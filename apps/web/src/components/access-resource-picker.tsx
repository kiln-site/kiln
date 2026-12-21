import { builtinPermissionPresets } from "@workspace/contracts/access-permissions"
import { memo, useState, type ReactNode } from "react"
import { ArrowLeftRight, Tag, Users } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@workspace/ui/components/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import {
  DatabaseKindIcon,
  RelayKindIcon,
  ServerKindIcon,
} from "@/components/instance-kind-icon"
import type { PermissionContext } from "@/components/permission-editor"
import type {
  AccessGrantScope,
  ResourceScope,
} from "@/lib/resource-permissions"
import type { getAccessResources } from "@/server/resource-access"

export type Resource = Awaited<
  ReturnType<typeof getAccessResources>
>["resources"][number]
export type AccessScope = AccessGrantScope & {
  name?: string
  relayName?: string
}
export const EMPTY_RESOURCES: Array<Resource> = []

export const scopeKey = (scope: ResourceScope) =>
  `${scope.relayId}:${scope.resourceType}:${scope.resourceId}`

/** The context chips for a scope, from whichever names are known. */
export function contextFor(
  scope: ResourceScope & { name?: string; relayName?: string }
): PermissionContext {
  return {
    scope: {
      relayId: scope.relayId,
      resourceType: scope.resourceType,
      resourceId: scope.resourceId,
    },
    relayName:
      scope.relayName ??
      (scope.resourceType === "relay" ? scope.name : undefined),
    resourceName: scope.resourceType === "relay" ? undefined : scope.name,
  }
}

export const ResourcePicker = memo(function ResourcePicker({
  resources,
  selected,
  onSelect,
  tags,
  onTag,
  onSearch,
  platform,
  onPlatform,
  loading,
  error,
  hasMore,
  onMore,
  onPrevious,
  hasPrevious,
  trigger,
  align = "end",
}: {
  resources: Array<Resource>
  selected: AccessScope | null
  onSelect: (resource: Resource) => void
  tags?: ReadonlyArray<{ id: string; name: string }> | undefined
  onTag?: (tagId: string, role: string) => void
  onSearch: (search: string) => void
  platform?: boolean
  onPlatform?: () => void
  loading?: boolean
  error?: string
  hasMore?: boolean
  onMore?: () => void
  onPrevious?: () => void
  hasPrevious?: boolean
  trigger?: ReactNode
  align?: "start" | "end"
}) {
  const [open, setOpen] = useState(false)
  const [tag, setTag] = useState<{ id: string; name: string }>()
  const [searchValue, setSearchValue] = useState("")
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setTag(undefined)
      }}
    >
      <PopoverTrigger asChild>
        {trigger ?? (
          <Button type="button" variant="outline" size="sm">
            <ArrowLeftRight />
            {selected ? "Change instance" : "Choose instance"}
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent
        align={align}
        className="w-[min(32rem,calc(100vw-2rem))] p-1.5"
      >
        {tag ? (
          <Command key="roles">
            <Button
              type="button"
              variant="ghost"
              className="justify-start"
              onClick={() => setTag(undefined)}
            >
              ← {tag.name}
            </Button>
            <CommandList aria-label="Role for current matches">
              <p className="type-meta px-2 py-1 text-muted-foreground">
                Choose a role for current matches without a direct grant
              </p>
              {builtinPermissionPresets.map((p) => (
                <CommandItem
                  key={p.key}
                  value={p.key}
                  onSelect={() => {
                    onTag?.(tag.id, p.key)
                    setOpen(false)
                    setTag(undefined)
                  }}
                >
                  {p.label}
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        ) : (
          <Command key="instances" shouldFilter={false}>
            <CommandInput
              aria-label="Find instances"
              placeholder={
                tags?.length
                  ? "Search by name, ID or tag…"
                  : "Search by name or ID…"
              }
              value={searchValue}
              onValueChange={(value) => {
                setSearchValue(value)
                onSearch(value)
              }}
            />
            <CommandList aria-label="Instances">
              {platform ? (
                <CommandItem
                  value="platform"
                  onSelect={() => {
                    onPlatform?.()
                    setOpen(false)
                  }}
                >
                  <Users />
                  Platform users
                </CommandItem>
              ) : null}
              {tags
                ?.filter((t) =>
                  t.name
                    .toLowerCase()
                    .includes(searchValue.trim().toLowerCase())
                )
                .map((t) => (
                  <CommandItem
                    key={t.id}
                    value={t.id}
                    onSelect={() => setTag(t)}
                  >
                    <Tag />
                    {t.name}
                    <span className="ml-auto text-xs text-muted-foreground">
                      Current matches
                    </span>
                  </CommandItem>
                ))}
              {resources.map((resource) => (
                <CommandItem
                  key={scopeKey(resource)}
                  value={scopeKey(resource)}
                  onSelect={() => {
                    onSelect(resource)
                    setOpen(false)
                  }}
                >
                  {resource.resourceType === "relay" ? (
                    <RelayKindIcon />
                  ) : resource.resourceType === "database" ? (
                    <DatabaseKindIcon />
                  ) : (
                    <ServerKindIcon />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{resource.name}</span>
                    <span className="block truncate font-mono text-xs text-muted-foreground">
                      {resource.resourceType === "relay"
                        ? resource.resourceId
                        : `${resource.resourceId} · ${resource.relayName}`}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {resource.resourceType === "instance"
                      ? "Game Server"
                      : resource.resourceType}
                  </span>
                </CommandItem>
              ))}
              <CommandEmpty>
                {loading
                  ? "Loading instances…"
                  : (error ?? "No instances found.")}
              </CommandEmpty>
            </CommandList>
            {hasPrevious ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={loading}
                onClick={onPrevious}
              >
                Previous instances
              </Button>
            ) : null}
            {hasMore ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={loading}
                onClick={onMore}
              >
                Load more instances
              </Button>
            ) : null}
            {error && resources.length ? (
              <p role="alert" className="px-3 py-2 text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </Command>
        )}
      </PopoverContent>
    </Popover>
  )
})
