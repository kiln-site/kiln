import { useMutation, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle, Trash2 } from "lucide-react"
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
import { queryKeys } from "@/lib/query-options"
import { deleteBackupStorage } from "@/server/backup-storage"
import type { BackupStorage } from "./model"

export function DeleteBackupStorageDialog({
  destination,
  onOpenChange,
  open,
}: {
  destination: BackupStorage
  onOpenChange: (open: boolean) => void
  open: boolean
}) {
  const queryClient = useQueryClient()
  const retry = destination.deleting
  const remove = useMutation({
    mutationFn: () => deleteBackupStorage({ data: { id: destination.id } }),
    onSettled: async () => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.backups.storage,
      })
    },
    onSuccess: () => {
      showToast({
        message: `${destination.name} deleted`,
        type: "success",
      })
      onOpenChange(false)
    },
  })

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {retry ? "Retry destination delete?" : "Delete destination?"}
          </DialogTitle>
          <DialogDescription>
            {retry
              ? `“${destination.name}” is still marked deleting. Retry purges remaining S3 prefixes, then removes the destination.`
              : `“${destination.name}” can only be deleted when no retained backups reference it. Incremental restic prefixes in this destination are purged; full archives and the backups of removed Relays stay in the bucket. Save its backup password before deleting it and check that it opens any backups you need.`}
          </DialogDescription>
        </DialogHeader>
        {destination.lastError ? (
          <p className="text-xs text-destructive">{destination.lastError}</p>
        ) : null}
        {remove.error ? (
          <p className="text-xs text-destructive">{remove.error.message}</p>
        ) : null}
        <DialogFooter>
          <Button
            variant="ghost"
            type="button"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            disabled={remove.isPending}
            type="button"
            variant="destructive"
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Trash2 />
            )}
            {retry ? "Retry delete" : "Delete destination"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
