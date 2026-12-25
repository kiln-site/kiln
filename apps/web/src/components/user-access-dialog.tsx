import { useTags } from "@/components/tags"
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import {
  ChevronDown,
  Plus,
  RadioTower,
  ShieldCheck,
  UserPlus,
  UserRound,
  X,
  type LucideIcon,
} from "lucide-react"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Dialog, DialogClose } from "@workspace/ui/components/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Input } from "@workspace/ui/components/input"
import { Skeleton } from "@workspace/ui/components/skeleton"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"
import {
  contextFor,
  EMPTY_RESOURCES,
  ResourcePicker,
  scopeKey,
  type AccessScope,
  type Resource,
} from "@/components/access-resource-picker"
import { UserAvatar } from "@/components/account-avatar"
import { PermissionDialogContent } from "@/components/permission-dialog"
import { RedactedText } from "@/components/redacted-text"
import type { PermissionAssignment } from "@/components/permission-editor"
import {
  UserAccessEditor,
  type AccessEditorTarget,
  type RemovedTarget,
} from "@/components/user-access-editor"
import { roleLabel } from "@/lib/managed-user"
import { tryExpandSelections } from "@/lib/permission-nodes"
import { grantOrInviteAccess, removePlatformAccess } from "@/server/access"
import {
  getAccessResources,
  getResourceAccess,
  inviteResourceAccess,
  updateResourceAccess,
} from "@/server/resource-access"
import {
  getUserAccess,
  type ManagedUser,
  type UserAccess,
} from "@/server/users"

type UserAccessGrant = UserAccess["grants"][number]

interface Draft extends PermissionAssignment {
  key: string
  scope: AccessScope
  /** The saved access this draft edits; new drafts send an invitation. */
  grant?: UserAccessGrant
}

const hasEntries = (draft: PermissionAssignment) =>
  draft.selections.length > 0 ||
  draft.presetIds.length > 0 ||
  draft.builtinKeys.length > 0
const assignmentKey = (assignment: PermissionAssignment) =>
  JSON.stringify([
    assignment.selections
      .map((selection) => `${selection.kind}:${selection.key}`)
      .sort(),
    [...assignment.presetIds].sort(),
    [...assignment.builtinKeys].sort(),
  ])
const changed = (draft: Draft) =>
  !draft.grant || assignmentKey(draft) !== assignmentKey(draft.grant)
const emptyDraft = (scope: AccessScope): Draft => ({
  key: scopeKey(scope),
  scope,
  selections: [],
  presetIds: [],
  builtinKeys: [],
})
const grantDraft = (grant: UserAccessGrant): Draft => ({
  key: scopeKey(grant.scope),
  scope: {
    ...grant.scope,
    name: grant.resourceName,
    relayName: grant.relayName,
  },
  grant,
  selections: grant.selections,
  presetIds: grant.presetIds,
  builtinKeys: grant.builtinKeys,
})

type PlatformRole = "none" | "platform_admin" | "relay_creator"

const platformRoleOf = (user?: ManagedUser): PlatformRole =>
  user?.role === "admin"
    ? "platform_admin"
    : user?.role === "relay_creator"
      ? "relay_creator"
      : "none"

function combineAccess(
  results: Array<{
    data?: Awaited<ReturnType<typeof getResourceAccess>>
    error: Error | null
    isPending: boolean
  }>
) {
  return results.map(({ data, error, isPending }) => ({
    data,
    error,
    isPending,
  }))
}

function invalidateAccess(client: ReturnType<typeof useQueryClient>) {
  void client.invalidateQueries({ queryKey: ["users"] })
  void client.invalidateQueries({ queryKey: ["user-access"] })
  void client.invalidateQueries({ queryKey: ["resource-access"] })
  void client.invalidateQueries({ queryKey: ["access"] })
}

/**
 * A person's access as permission entries, each on a Relay, game server, or
 * database. With `userId` it edits what they hold everywhere; without it, it
 * invites someone. Contexts they don't have yet are sent as invitations.
 */
export const UserAccessDialog = memo(function UserAccessDialog({
  userId,
  initialScope,
  platform,
  onClose,
}: {
  userId?: string
  initialScope?: AccessScope
  /** A platform administrator, who may change platform roles. */
  platform: boolean
  onClose: () => void
}) {
  const [busy, setBusy] = useState(false)
  // Read once per opening: a refetch mid-edit would reset the form, and
  // saving checks each grant's revision, so a stale copy can't overwrite.
  const access = useQuery({
    queryKey: ["user-access", userId],
    queryFn: () => getUserAccess({ data: { userId: userId! } }),
    enabled: !!userId,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      {!userId ? (
        <AccessForm
          initialScope={initialScope}
          platform={platform}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      ) : access.data ? (
        <AccessForm
          access={access.data}
          platform={platform}
          onBusyChange={setBusy}
          onClose={onClose}
        />
      ) : (
        <PermissionDialogContent
          title="Manage user"
          description="Loading their access."
          footer={
            <Button variant="outline" className="sm:ml-auto" onClick={onClose}>
              Close
            </Button>
          }
        >
          {access.error ? (
            <p role="alert" className="type-support p-5 text-destructive">
              {access.error.message}
            </p>
          ) : (
            <div className="space-y-2 p-4" aria-label="Loading access">
              {Array.from({ length: 6 }, (_, index) => (
                <Skeleton key={index} className="h-12 w-full" />
              ))}
            </div>
          )}
        </PermissionDialogContent>
      )}
    </Dialog>
  )
})

function AccessForm({
  access,
  initialScope,
  platform,
  onBusyChange,
  onClose,
}: {
  access?: UserAccess
  initialScope?: AccessScope
  platform: boolean
  onBusyChange: (busy: boolean) => void
  onClose: () => void
}) {
  const client = useQueryClient()
  const user = access?.user
  const [email, setEmail] = useState("")
  // The platform role saves with everything else; an invitation carries it.
  // Until it's picked, the role follows what the server last said, so a
  // refetch after someone else changes it can't turn it into a change here.
  const initialRole = platformRoleOf(user)
  const [pickedRole, setRole] = useState<PlatformRole | null>(null)
  const role = pickedRole ?? initialRole
  const roleChanged = role !== initialRole
  const [drafts, setDrafts] = useState<Array<Draft>>(() => [
    ...(initialScope &&
    !access?.grants.some(
      (grant) =>
        grant.relayEnabled && scopeKey(grant.scope) === scopeKey(initialScope)
    )
      ? [emptyDraft(initialScope)]
      : []),
    // Disabled Relays can't load what's grantable; removal still covers them.
    ...(access?.grants.filter((grant) => grant.relayEnabled).map(grantDraft) ??
      []),
  ])
  const [removed, setRemoved] = useState<Array<UserAccessGrant>>([])
  const [activeKey, setActiveKey] = useState<string | undefined>(() =>
    initialScope ? scopeKey(initialScope) : drafts[0]?.key
  )

  const grantable = useQueries({
    queries: drafts.map((draft) => ({
      queryKey: [
        "resource-access",
        draft.scope.relayId,
        draft.scope.resourceType,
        draft.scope.resourceId,
        "grantable",
      ],
      queryFn: () =>
        getResourceAccess({
          data: {
            relayId: draft.scope.relayId,
            resourceType: draft.scope.resourceType,
            resourceId: draft.scope.resourceId,
            includePeople: false,
          },
        }),
      staleTime: 30_000,
    })),
    combine: combineAccess,
  })
  const ownedTargets = useMemo<Array<AccessEditorTarget>>(
    () =>
      (access?.owned ?? []).map((resource) => ({
        key: `owned:${scopeKey(resource.scope)}`,
        context: contextFor({
          ...resource.scope,
          name: resource.resourceName,
          relayName: resource.relayName,
        }),
        status: { label: "In charge", tone: "neutral" },
        saved: true,
        locked:
          resource.scope.resourceType === "app"
            ? "Whoever's in charge of an app can see it and its logs, delete it, and hand it on. Configuring it takes app permissions on its Relay. Put someone else in charge to change this."
            : resource.scope.resourceType === "instance"
              ? "Whoever's in charge of a game server holds every permission on it but its terminal, which takes instance.terminal on its Relay. Put someone else in charge to change this."
              : `Whoever's in charge of a ${
                  resource.scope.resourceType === "database"
                    ? "database"
                    : "Relay"
                } holds every permission on it. Put someone else in charge to change this.`,
        selections: [],
        presetIds: [],
        builtinKeys: [],
      })),
    [access?.owned]
  )
  const targets = useMemo<Array<AccessEditorTarget>>(
    () => [
      ...drafts.map((draft, index): AccessEditorTarget => {
        const result = grantable[index]
        return {
          key: draft.key,
          context: contextFor(draft.scope),
          access: result?.data,
          loading: !result || result.isPending,
          notice:
            !result || result.isPending
              ? "Loading permissions…"
              : result.error
                ? result.error.message
                : !draft.grant && !result.data?.canInvite
                  ? "You can't invite people to this resource."
                  : draft.grant && !result.data?.canManage
                    ? "You can't change access on this resource."
                    : undefined,
          status:
            draft.grant?.state === "pending"
              ? { label: "Invitation pending", tone: "warning" }
              : undefined,
          saved: !!draft.grant,
          change: !draft.grant
            ? hasEntries(draft)
              ? "new"
              : undefined
            : !hasEntries(draft)
              ? "revoke"
              : changed(draft)
                ? "edited"
                : undefined,
          selections: draft.selections,
          presetIds: draft.presetIds,
          builtinKeys: draft.builtinKeys,
        }
      }),
      ...ownedTargets,
    ],
    [drafts, grantable, ownedTargets]
  )

  const change = useCallback(
    (key: string, assignment: PermissionAssignment) =>
      setDrafts((current) =>
        current.map((draft) =>
          draft.key === key ? { ...draft, ...assignment } : draft
        )
      ),
    []
  )
  // Undoing a removal brings back the saved access as it was.
  const restoreTarget = useCallback(
    (key: string) => {
      const grant = removed.find((entry) => scopeKey(entry.scope) === key)
      if (!grant) return
      setRemoved((list) => list.filter((entry) => entry !== grant))
      setDrafts((current) =>
        current.some((draft) => draft.key === key)
          ? current
          : [...current, grantDraft(grant)]
      )
      setActiveKey(key)
    },
    [removed]
  )
  const removedTargets = useMemo<Array<RemovedTarget>>(
    () =>
      removed.map((grant) => ({
        key: scopeKey(grant.scope),
        context: contextFor({
          ...grant.scope,
          name: grant.resourceName,
          relayName: grant.relayName,
        }),
      })),
    [removed]
  )
  // Saved access moves to the removal list, revoked on save; an unsaved
  // resource is just dropped. Updaters stay pure: StrictMode runs them twice.
  const removeTarget = useCallback(
    (key: string) => {
      const grant = drafts.find((entry) => entry.key === key)?.grant
      if (grant)
        setRemoved((list) => (list.includes(grant) ? list : [...list, grant]))
      setDrafts((current) => current.filter((entry) => entry.key !== key))
      setActiveKey((current) => (current === key ? undefined : current))
    },
    [drafts]
  )
  // New contexts go on top, where they're visible. Picking one that was
  // removed brings its saved access back; unused new ones are dropped.
  const pickContext = useCallback(
    (resource: Resource) => {
      const key = scopeKey(resource)
      const restored = removed.find((grant) => scopeKey(grant.scope) === key)
      if (restored)
        setRemoved((list) => list.filter((grant) => grant !== restored))
      setDrafts((current) => {
        if (current.some((draft) => draft.key === key)) return current
        const kept = current.filter((draft) => draft.grant || hasEntries(draft))
        if (kept.filter((draft) => !draft.grant).length >= 25) return kept
        return [restored ? grantDraft(restored) : emptyDraft(resource), ...kept]
      })
      setActiveKey(key)
    },
    [removed]
  )

  const [search, setSearch] = useState("")
  const [offset, setOffset] = useState(0)
  const resources = useQuery({
    queryKey: ["access-resources", search, offset],
    queryFn: () => getAccessResources({ data: { search, offset } }),
  })
  const searchResources = useCallback((value: string) => {
    setSearch(value)
    setOffset(0)
  }, [])
  const previousResources = useCallback(
    () => setOffset((current) => Math.max(0, current - 50)),
    []
  )
  const nextResources = useCallback(
    () => setOffset((current) => current + 50),
    []
  )
  // Resolve once for review. The normal per-scope editor and invitation
  // handlers check capabilities and authority again before saving.
  const { tags, admin } = useTags()
  const pickTag = useMutation({
    mutationFn: ({ tagId }: { tagId: string; role: string }) =>
      getAccessResources({ data: { tagId, limit: 100 } }),
    onError: (error) => showToast({ type: "error", message: error.message }),
    onSuccess: ({ resources: matches, hasMore }, { role }) => {
      const kept = drafts.filter((d) => d.grant || hasEntries(d))
      const skip = new Set([
        ...kept.map((d) => d.key),
        ...removed.map((g) => scopeKey(g.scope)),
        ...(access?.owned ?? []).map((o) => scopeKey(o.scope)),
      ])
      const fresh = matches
        .filter((m) => !skip.has(scopeKey(m)))
        .map((m) => ({ ...emptyDraft(m), builtinKeys: [role] }))
      if (hasMore || fresh.length + kept.filter((d) => !d.grant).length > 25) {
        showToast({
          type: "warning",
          message: "Too many matches. Select up to 25 new instances at a time.",
        })
        return
      }
      if (!fresh[0]) {
        showToast({
          type: "warning",
          message: "No new Relays, game servers or databases to add.",
        })
        return
      }
      setDrafts([...fresh, ...kept])
      setActiveKey(fresh[0].key)
    },
  })
  const contextPicker = (
    <ResourcePicker
      resources={resources.data?.resources ?? EMPTY_RESOURCES}
      selected={null}
      onSelect={pickContext}
      tags={admin ? tags : undefined}
      onTag={(tagId, role) => pickTag.mutate({ tagId, role })}
      onSearch={searchResources}
      loading={resources.isFetching}
      error={resources.error?.message}
      hasPrevious={offset > 0}
      onPrevious={previousResources}
      hasMore={resources.data?.hasMore}
      onMore={nextResources}
      align="start"
      trigger={
        <Button
          type="button"
          disabled={pickTag.isPending}
          variant="outline"
          size="sm"
          className="shrink-0"
        >
          <Plus />
          Add
        </Button>
      }
    />
  )

  const invites = drafts.filter((draft) => !draft.grant && hasEntries(draft))
  const revokes = [
    ...removed,
    ...drafts.flatMap((draft) =>
      draft.grant && !hasEntries(draft) ? [draft.grant] : []
    ),
  ]
  const updates = drafts.filter(
    (draft) => draft.grant && hasEntries(draft) && changed(draft)
  )
  // A saved entry its resource no longer supports must go before that grant
  // saves. Grants left as they are aren't sent, so they don't hold up the
  // rest, such as a role change.
  const written = new Set([...updates, ...invites].map((draft) => draft.key))
  const blocked = targets.some(
    (target) =>
      written.has(target.key) &&
      target.access &&
      target.selections.some(
        (selection) =>
          tryExpandSelections(
            [selection],
            target.context.scope.resourceType,
            target.access?.supportedCapabilities
          ) === null
      )
  )
  const changeCount =
    invites.length + revokes.length + updates.length + (roleChanged ? 1 : 0)

  // Revokes, updates and invitations, then a new user's role with their
  // invitations.
  const saveResources = async (
    recipient: string,
    changeRole: () => Promise<unknown>
  ) => {
    for (const grant of revokes)
      await updateResourceAccess({
        data: {
          ...grant.scope,
          id: grant.id,
          revision: grant.revision,
          revoke: true,
          selections: [],
          presetIds: [],
          builtinKeys: [],
        },
      })
    for (const draft of updates)
      await updateResourceAccess({
        data: {
          ...draft.grant!.scope,
          id: draft.grant!.id,
          revision: draft.grant!.revision,
          selections: draft.selections,
          presetIds: draft.presetIds,
          builtinKeys: draft.builtinKeys,
        },
      })
    const invited = invites.length
      ? await inviteResourceAccess({
          data: {
            email: recipient,
            targets: invites.map((draft) => ({
              relayId: draft.scope.relayId,
              resourceType: draft.scope.resourceType,
              resourceId: draft.scope.resourceId,
              selections: draft.selections,
              presetIds: draft.presetIds,
              builtinKeys: draft.builtinKeys,
            })),
          },
        })
      : null
    if (!user && roleChanged) await changeRole()
    const results = invited?.invitations ?? []
    return {
      sent: results.filter((invitation) => !invitation.existing).length,
      // Resources they already have access to, or own, are skipped by the
      // server and keep their current permissions.
      skipped: results.flatMap((invitation) =>
        invitation.existing ? [invitation.resourceName] : []
      ),
      roleChanged,
    }
  }

  // Whether this save's role change went through, so a later failure says so
  // rather than reading as if nothing saved.
  const roleSaved = useRef(false)
  const save = useMutation({
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: async () => {
      const recipient = user?.email ?? email.trim()
      const changeRole = () =>
        role === "none"
          ? removePlatformAccess({ data: { userId: user!.id } })
          : grantOrInviteAccess({
              data: { userId: user?.id, email: recipient, accessType: role },
            })
      // An existing user's role goes first: it's what the server is likeliest
      // to refuse (the last Kiln Admin), and refusing it then leaves nothing
      // half saved. A new user's goes out with their invitations.
      roleSaved.current = false
      if (user && roleChanged) {
        await changeRole()
        roleSaved.current = true
      }
      return saveResources(recipient, changeRole)
    },
    onSuccess: ({ sent, skipped, roleChanged }) => {
      invalidateAccess(client)
      if (roleChanged) void client.invalidateQueries({ queryKey: ["auth"] })
      const skippedNote = skipped.length
        ? `${skipped.length === 1 ? skipped[0] : `${skipped.length} resources`}: they already have access there, so nothing changed. Edit it from the Users table.`
        : null
      if (!sent && !roleChanged && !updates.length && !revokes.length) {
        // Nothing happened; keep the dialog so they can adjust it.
        showToast({
          type: "error",
          message: skippedNote ?? "Nothing was sent",
        })
        return
      }
      showToast({
        type: skippedNote ? "info" : "success",
        message: [
          user
            ? sent
              ? `Access updated. ${sent} invitation${sent === 1 ? "" : "s"} sent.`
              : updates.length || revokes.length
                ? "Access updated."
                : "Platform role updated."
            : sent
              ? `${sent} invitation${sent === 1 ? "" : "s"} sent. Each resource is accepted separately.`
              : "Platform role updated.",
          skippedNote,
        ]
          .filter(Boolean)
          .join(" "),
      })
      onClose()
    },
    onError: (error) => {
      invalidateAccess(client)
      showToast({
        type: "error",
        message: roleSaved.current
          ? `Platform role updated. Some access changes failed: ${error.message}`
          : error.message,
      })
    },
  })

  const rolePicker = platform ? (
    <PlatformRolePicker
      value={role}
      changed={roleChanged}
      disabled={save.isPending}
      onChange={setRole}
    />
  ) : null
  const header = user ? (
    <UserHeader user={user} rolePicker={rolePicker} />
  ) : (
    // One row like the user dialog's header: who, then the close button. On
    // phones the fields drop below.
    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-3 sm:min-h-16 sm:flex-nowrap">
      <span className="flex size-10 shrink-0 items-center justify-center border bg-muted/30">
        <UserPlus
          aria-hidden
          className="size-[1.125rem] text-muted-foreground"
        />
      </span>
      <p className="min-w-0 flex-1 truncate font-heading text-lg font-semibold tracking-[-0.03em] sm:flex-none sm:text-xl">
        Add user
      </p>
      <div className="order-last flex w-full gap-2 sm:order-none sm:w-auto sm:flex-1">
        <Input
          type="email"
          data-dialog-focus
          aria-label="Email address"
          placeholder="person@example.com"
          className="min-w-0 flex-1"
          value={email}
          disabled={save.isPending}
          onChange={(event) => setEmail(event.target.value)}
        />
        {rolePicker}
      </div>
      <HeaderClose />
    </div>
  )

  return (
    <PermissionDialogContent
      className="sm:max-w-5xl"
      showCloseButton={false}
      title={user ? `Manage ${user.name}` : "Add user"}
      description={
        user
          ? `Permissions ${user.name} holds on Relays, game servers, and databases.`
          : "Invite someone and choose what they can do on each resource."
      }
      header={header}
      footer={
        <>
          <p className="type-meta mr-auto text-muted-foreground">
            {saveSummary(
              invites.length,
              updates.length,
              revokes.length,
              // A new user's role goes out with their invitation.
              user && roleChanged ? role : undefined
            )}
          </p>
          <Button variant="outline" disabled={save.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={
              save.isPending ||
              blocked ||
              !changeCount ||
              (!user && !email.trim())
            }
            onClick={() => save.mutate()}
          >
            {save.isPending
              ? "Saving…"
              : user
                ? "Save changes"
                : invites.length > 1
                  ? `Send ${invites.length} invitations`
                  : "Send invitation"}
          </Button>
        </>
      }
    >
      <UserAccessEditor
        targets={targets}
        removed={removedTargets}
        activeKey={activeKey}
        onActiveChange={setActiveKey}
        onChange={change}
        onRemove={removeTarget}
        onRestore={restoreTarget}
        addButton={contextPicker}
        disabled={save.isPending}
        emptyTitle={user ? "No access yet" : "Choose what they can reach"}
        emptyMessage={
          user
            ? `Add a Relay, game server, or database, then pick a role for ${user.name} there.`
            : "Add a Relay, game server, or database, then pick a role. Each one is sent as its own invitation."
        }
      />
    </PermissionDialogContent>
  )
}

function saveSummary(
  invites: number,
  updates: number,
  revokes: number,
  role?: PlatformRole
) {
  const parts = [
    role ? `Now ${roleLabel(role)}` : null,
    updates ? `${updates} updated` : null,
    revokes ? `${revokes} removed` : null,
    invites ? `${invites} invitation${invites === 1 ? "" : "s"} to send` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(" · ") : "No changes"
}

const platformRoles: ReadonlyArray<{
  value: PlatformRole
  icon: LucideIcon
  description: string
}> = [
  {
    value: "none",
    icon: UserRound,
    description: "Only the access granted here",
  },
  {
    value: "relay_creator",
    icon: RadioTower,
    description: "Can also pair new Relays",
  },
  {
    value: "platform_admin",
    icon: ShieldCheck,
    description: "Manages everything in Kiln",
  },
]

/** Their role across Kiln, picked from the header; it saves with the rest. */
function PlatformRolePicker({
  value,
  changed,
  disabled,
  onChange,
}: {
  value: PlatformRole
  changed: boolean
  disabled: boolean
  onChange: (role: PlatformRole) => void
}) {
  const current =
    platformRoles.find((role) => role.value === value) ?? platformRoles[0]!
  const Icon = current.icon
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          aria-label={`Platform role: ${roleLabel(value)}`}
          className={cn(
            "shrink-0 gap-2 px-2.5",
            changed && "border-primary/60 bg-primary/[0.06]"
          )}
        >
          <Icon
            aria-hidden
            className={cn(
              value === "platform_admin"
                ? "text-primary-ink"
                : "text-muted-foreground"
            )}
          />
          <span className="truncate">{roleLabel(value)}</span>
          <ChevronDown aria-hidden className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="type-technical-label text-muted-foreground">
          Platform role
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next) => onChange(next as PlatformRole)}
        >
          {platformRoles.map((role) => (
            <DropdownMenuRadioItem
              key={role.value}
              value={role.value}
              className="items-start py-1.5"
            >
              <role.icon aria-hidden className="mt-0.5 text-muted-foreground" />
              <span className="flex min-w-0 flex-col">
                <span>{roleLabel(role.value)}</span>
                <span className="type-meta text-muted-foreground">
                  {role.description}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function UserHeader({
  user,
  rolePicker,
}: {
  user: ManagedUser
  /** For platform administrators; others see the role as a badge. */
  rolePicker: ReactNode
}) {
  return (
    // Laid out like the user dialog's header, with the role beside the close
    // button.
    <div className="flex items-center gap-x-3 sm:min-h-16 sm:gap-x-4">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <UserAvatar name={user.name} userId={user.id} size="lg" />
        <div className="min-w-0 flex-1">
          <p className="flex min-w-0 items-baseline gap-1.5 font-heading tracking-[-0.03em]">
            <span className="min-w-0 truncate text-lg font-semibold sm:text-xl">
              {user.name}
            </span>
            <span className="shrink-0 text-border">/</span>
            <span className="shrink-0 text-sm font-medium text-muted-foreground sm:text-base">
              Access
            </span>
          </p>
          <p className="type-meta mt-0.5 flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <RedactedText
              label="email address"
              value={user.email}
              className="-mx-1 -my-0.5 min-w-0 truncate px-1 py-0.5 font-mono"
            />
            {rolePicker ? (
              user.invitedRole && user.role !== "admin" ? (
                <span className="shrink-0 max-sm:hidden">
                  · Invited as {roleLabel(user.invitedRole)}
                </span>
              ) : null
            ) : (
              <UserBadges user={user} />
            )}
          </p>
        </div>
      </div>
      {rolePicker}
      <HeaderClose />
    </div>
  )
}

/** The dialog's close button, in line with its header like the user dialog's. */
function HeaderClose() {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />
      <DialogClose
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
          />
        }
      >
        <X />
        <span className="sr-only">Close</span>
      </DialogClose>
    </div>
  )
}

/** Status and platform role beside a person's name. */
export const UserBadges = memo(function UserBadges({
  user,
}: {
  user: Pick<ManagedUser, "role" | "invitedRole">
}) {
  const role =
    user.role === "admin" || user.role === "relay_creator"
      ? roleLabel(user.role)
      : user.invitedRole
        ? `Invited as ${roleLabel(user.invitedRole)}`
        : null
  return role ? (
    <Badge
      variant="outline"
      className={cn(
        "shrink-0",
        user.role === "admin" && "border-primary/40 text-primary-ink"
      )}
    >
      {role}
    </Badge>
  ) : null
})
