import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowRightLeft, LoaderCircle } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"

import { transferAppOwnership } from "@/server/access"

// Puts someone else in charge of an app. They're named by email, so whoever is
// now doesn't see who else can reach the Relay.
export function AppTransferOwnershipDialog({
  appId,
  open,
  relayId,
  onOpenChange,
}: {
  appId: string
  open: boolean
  relayId: string
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const [email, setEmail] = React.useState("")
  const transfer = useMutation({
    mutationFn: () => transferAppOwnership({ data: { appId, email, relayId } }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["app-owner", relayId, appId],
      })
      showToast({ message: "They're in charge now", type: "success" })
      onOpenChange(false)
      setEmail("")
    },
  })
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!transfer.isPending) onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-md">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            transfer.mutate()
          }}
        >
          <DialogHeader>
            <DialogTitle>Put someone else in charge?</DialogTitle>
            <DialogDescription>
              The app acts as them: they can see it and its logs, delete it, and
              hand it on. Its workspace still owns it. They need access to its
              Relay. You keep what your Relay permissions give you. Remove
              Personal variable grants and redeploy first.
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="Their email"
            autoComplete="off"
            onChange={(event) => setEmail(event.target.value)}
            placeholder="person@example.com"
            required
            type="email"
            value={email}
          />
          {transfer.error ? (
            <p className="text-xs text-destructive">{transfer.error.message}</p>
          ) : null}
          <DialogFooter>
            <Button
              disabled={transfer.isPending}
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={transfer.isPending || !email.trim()}
              type="submit"
              variant="destructive"
            >
              {transfer.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <ArrowRightLeft />
              )}
              Put in charge
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
