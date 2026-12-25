import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { showToast } from "@workspace/ui/components/sonner"
import { roleLabel, roleRank } from "@/lib/managed-user"
import {
  grantOrInviteAccess,
  removePlatformAccess,
  revokeAccessInvitation,
} from "@/server/access"
import {
  decideResourceInvitation,
  updateResourceAccess,
} from "@/server/resource-access"
import { revokeAllSessions } from "@/server/sessions"
import { removeWorkspace, removeWorkspaceMember } from "@/server/workspaces"
import { getUserAccess, setUserStatus, type ManagedUser } from "@/server/users"

// The confirmations a person's account changes take, from the Users table's
// rows and from a person's dialog.

export function invalidateUsers(client: ReturnType<typeof useQueryClient>) {
  void client.invalidateQueries({ queryKey: ["users"] })
  void client.invalidateQueries({ queryKey: ["resource-access"] })
  void client.invalidateQueries({ queryKey: ["access"] })
}

export function RemoveUserDialog({
  user,
  onClose,
  onRemoved,
}: {
  user: ManagedUser
  onClose: () => void
  /** After they're removed, before `onClose`. */
  onRemoved?: () => void
}) {
  const client = useQueryClient()
  const remove = useMutation({
    // Platform access goes first. Every grant is then revoked through the
    // same path as the Access page, so each Relay hears about it.
    mutationFn: async () => {
      let access = await getUserAccess({ data: { userId: user.id } })
      // Ownership can arrive after the table loaded, and removal would leave
      // it in place, so check again before changing anything.
      if (access.user.access.owned)
        throw new Error(
          `${user.name} is in charge of something now. Put someone else in charge before removing them.`
        )
      const kept = access.workspaces.find(({ removal }) => removal === "refuse")
      if (kept)
        throw new Error(
          `Only ${user.name} owns the workspace ${kept.name}. Give it another owner, or empty it, before removing them.`
        )
      // Their own workspace follows it, and Kiln's own Relays leave with it.
      if (
        access.user.role === "admin" ||
        access.user.role === "relay_creator"
      ) {
        await removePlatformAccess({ data: { userId: user.id } })
        access = await getUserAccess({ data: { userId: user.id } })
      }
      const left = access.workspaces.filter(({ removal }) => removal !== "keep")
      for (const { id: workspaceId, removal } of left)
        await (removal === "delete"
          ? removeWorkspace({ data: { workspaceId } })
          : removeWorkspaceMember({ data: { member: user.id, workspaceId } }))
      // Leaving one takes back what they were given on its Relays.
      if (left.length)
        access = await getUserAccess({ data: { userId: user.id } })
      for (const grant of access.grants)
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
      for (const id of access.platformInvitationIds)
        await revokeAccessInvitation({ data: { id } })
    },
    onSuccess: () => {
      invalidateUsers(client)
      showToast({ type: "success", message: `${user.name} removed` })
      onRemoved?.()
      onClose()
    },
    onError: (error) => {
      invalidateUsers(client)
      showToast({ type: "error", message: error.message })
    },
  })
  const pending = user.state === "pending"
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove {user.name}?</DialogTitle>
          <DialogDescription>
            {pending
              ? "Their invitations are cancelled and they're taken off this list. You can invite them again later."
              : "They lose access to every Relay, game server, and database, and their platform role and open invitations are removed. Their account stays, so they can still sign in; disable it to stop that."}
            {user.access.workspaces
              ? " They also leave their workspaces, and one that's empty without them is deleted."
              : null}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={remove.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? "Removing…" : "Remove"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function UserStatusDialog({
  user,
  onClose,
}: {
  user: ManagedUser
  onClose: () => void
}) {
  const client = useQueryClient()
  const enabled = user.status === "enabled"
  const update = useMutation({
    mutationFn: () =>
      setUserStatus({
        data: { userId: user.id, status: enabled ? "disabled" : "enabled" },
      }),
    onSuccess: () => {
      invalidateUsers(client)
      showToast({
        type: "success",
        message: `${user.name} ${enabled ? "disabled" : "enabled"}`,
      })
      onClose()
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !update.isPending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {enabled ? "Disable" : "Enable"} {user.name}?
          </DialogTitle>
          <DialogDescription>
            {enabled
              ? "They're signed out and can't sign in until you enable them again. Their access is kept."
              : "They can sign in again with the access they had."}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={update.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant={enabled ? "destructive" : "default"}
            disabled={update.isPending}
            onClick={() => update.mutate()}
          >
            {enabled ? "Disable account" : "Enable account"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// The same as Log out everywhere in a person's own settings.
export function SignOutSessionsDialog({
  user,
  onClose,
}: {
  user: ManagedUser
  onClose: () => void
}) {
  const client = useQueryClient()
  const signOut = useMutation({
    mutationFn: () => revokeAllSessions({ data: { userId: user.id } }),
    onSuccess: ({ revoked }) => {
      invalidateUsers(client)
      showToast({
        type: revoked ? "success" : "info",
        message: revoked
          ? `${user.name} is logged out everywhere`
          : `${user.name} had no sessions left`,
      })
      onClose()
    },
    onError: (error) => showToast({ type: "error", message: error.message }),
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !signOut.isPending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Log {user.name} out everywhere?</DialogTitle>
          <DialogDescription>
            Every session they have is revoked, and what those sessions opened
            on Relays closes. They can sign in again right away; disable their
            account to stop that.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={signOut.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            disabled={signOut.isPending}
            onClick={() => signOut.mutate()}
          >
            {signOut.isPending ? "Logging out…" : "Log out everywhere"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function AcceptInvitationsDialog({
  user,
  onClose,
}: {
  user: ManagedUser
  onClose: () => void
}) {
  const client = useQueryClient()
  const count = user.access.pending + (user.invitedRole ? 1 : 0)
  const accept = useMutation({
    // Resource invitations are accepted for them and recorded as accepted by
    // you. A platform role has no accept path, so it is assigned and its
    // invitation cancelled.
    mutationFn: async () => {
      const access = await getUserAccess({ data: { userId: user.id } })
      let accepted = 0
      for (const grant of access.grants)
        if (
          grant.relayEnabled &&
          grant.state === "pending" &&
          grant.invitationId
        ) {
          await decideResourceInvitation({
            data: { id: grant.invitationId, decision: "accept", force: true },
          })
          accepted += 1
        }
      const invited = access.user.invitedRole
      if (invited) {
        // Like accepting it themselves, never trade a stronger role they
        // already hold for the one the invitation offered.
        if (roleRank(invited) > roleRank(access.user.role))
          await grantOrInviteAccess({
            data: { userId: user.id, email: user.email, accessType: invited },
          })
        for (const id of access.platformInvitationIds)
          await revokeAccessInvitation({ data: { id } })
        accepted += 1
      }
      return accepted
    },
    onSuccess: (accepted) => {
      invalidateUsers(client)
      showToast({
        type: accepted ? "success" : "info",
        message: accepted
          ? `Accepted for ${user.name}`
          : `${user.name} has no open invitations left`,
      })
      onClose()
    },
    onError: (error) => {
      invalidateUsers(client)
      showToast({ type: "error", message: error.message })
    },
  })
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !accept.isPending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Accept {count === 1 ? "invitation" : `${count} invitations`} for{" "}
            {user.name}?
          </DialogTitle>
          <DialogDescription>
            They get this access right away, without accepting it themselves.
            {user.invitedRole
              ? ` That includes the ${roleLabel(user.invitedRole)} role.`
              : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={accept.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button disabled={accept.isPending} onClick={() => accept.mutate()}>
            {accept.isPending
              ? "Accepting…"
              : count === 1
                ? "Accept invitation"
                : "Accept invitations"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
