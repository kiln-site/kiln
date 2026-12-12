import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { KeyRound, LoaderCircle } from "lucide-react"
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
import { ConfirmDialog } from "@/components/network/network-page"
import {
  deleteAppDestination,
  forgetUnusedStorage,
  updateAppDestination,
} from "@/server/app-destinations"
import { appDestinationsQuery } from "@/lib/query-options"
import type { AppStorage, Allocation } from "./model"
import { CredentialFields, CredentialForm } from "./destination-types"

export type AppAction = "storage" | "rotate" | "pause" | "resume" | "forget"

type Change =
  | { action: "forget" | "pause" | "resume" }
  | { action: "rotate"; fields: FormData }
  | { action: "release"; allocation: Allocation }

async function applyChange(id: string, change: Change) {
  switch (change.action) {
    case "release":
      await forgetUnusedStorage({ data: { id: change.allocation.id } })
      return "Storage forgotten. Files remain in the bucket."
    case "forget":
      await deleteAppDestination({ data: { id } })
      return "Connection forgotten. Stored files are unchanged."
    default: {
      const { synced } = await updateAppDestination({
        data: {
          id,
          change:
            change.action === "rotate"
              ? {
                  accessKeyId: String(
                    change.fields.get("accessKeyId") ?? ""
                  ).trim(),
                  secretAccessKey: String(
                    change.fields.get("secretAccessKey") ?? ""
                  ),
                }
              : { enabled: change.action === "resume" },
        },
      })
      return synced
        ? "Relay storage access updated"
        : "Saved. Offline Relays will apply the change when they reconnect."
    }
  }
}

const confirmations = {
  forget: {
    verb: "Forget",
    body: "Remove the saved connection from Kiln. Stored files stay in the bucket. You’ll need the keys to reconnect.",
  },
  pause: {
    verb: "Pause",
    body: "All Apps using this destination will lose read and write access as each Relay confirms this change.",
  },
  resume: {
    verb: "Resume",
    body: "The Relays will restore storage access for the Apps using this destination.",
  },
}

export function AppStorageDialog({
  action,
  app,
  onClose,
}: {
  action: AppAction
  app: AppStorage
  onClose: () => void
}) {
  const client = useQueryClient()
  const [forget, setForget] = React.useState<Allocation | null>(null)
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: (change: Change) => applyChange(app.id, change),
    onSuccess: async (message, change) => {
      await client.invalidateQueries({
        queryKey: appDestinationsQuery.queryKey,
      })
      showToast({ message, type: "success" })
      if (change.action === "release") setForget(null)
      else onClose()
    },
  })
  const pending = mutation.isPending
  const error = mutation.error?.message ?? null
  const onOpenChange = (open: boolean) => {
    if (!open && !pending) onClose()
  }
  if (action === "rotate")
    return (
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rotate key for {app.name}</DialogTitle>
            <DialogDescription>
              Hearth verifies the replacement key before sending it to the
              Relay. Apps keep their local keys.
            </DialogDescription>
          </DialogHeader>
          <CredentialForm
            className="space-y-4"
            onSave={(fields) => {
              if (!pending) mutation.mutate({ action, fields })
            }}
          >
            <fieldset disabled={pending}>
              <CredentialFields />
            </fieldset>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <KeyRound />
                )}
                Verify and rotate
              </Button>
            </DialogFooter>
          </CredentialForm>
        </DialogContent>
      </Dialog>
    )
  if (action !== "storage") {
    const { verb, body } = confirmations[action]
    return (
      <ConfirmDialog
        title={verb + " " + app.name + "?"}
        action={verb + " destination"}
        onOpenChange={onOpenChange}
        error={error}
        pending={pending}
        onConfirm={() => mutation.mutate({ action })}
      >
        {body}
        {action === "forget" &&
          app.relayScope === "platform" &&
          " Users without another matching connection will lose access to retained storage until an admin reconnects it."}
      </ConfirmDialog>
    )
  }
  if (forget)
    return (
      <ConfirmDialog
        title={"Forget storage for " + forget.name + "?"}
        action="Forget storage"
        error={error}
        pending={pending}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setForget(null)
            mutation.reset()
          }
        }}
        onConfirm={() =>
          mutation.mutate({ action: "release", allocation: forget })
        }
      >
        Files stay in the bucket. Kiln will release the path and you won’t be
        able to reattach this storage. This can’t be undone.
        <code className="mt-2 block break-all">{forget.id}</code>
      </ConfirmDialog>
    )
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Storage on {app.name}</DialogTitle>
          <DialogDescription>
            Each App gets its own key. Only one App can write to a folder at a
            time.
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[55dvh] overflow-y-auto">
          {app.allocations.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No storage yet. Select this destination when installing an App.
            </p>
          ) : (
            <ul className="divide-y">
              {app.allocations.map((s) => (
                <li
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-medium">{s.name}</p>
                    <p className="type-support">
                      {s.pending
                        ? "Waiting for Relay"
                        : s.writer
                          ? "Writer · " +
                            (s.writerName ? s.writerName + " · " : "") +
                            s.writer
                          : "Available to reuse"}{" "}
                      · {s.readers} read-only
                    </p>
                    <code className="type-meta block break-all text-muted-foreground">
                      {s.id}
                    </code>
                  </div>
                  {!s.pending && !s.writer && !s.readers && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setForget(s)}
                    >
                      Forget storage
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
