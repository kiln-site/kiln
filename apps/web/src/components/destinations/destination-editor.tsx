import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, LoaderCircle, FolderKey, Globe, Network } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { showToast } from "@workspace/ui/components/sonner"
import {
  CatalogChoice,
  CatalogDialog,
  CatalogLayout,
  CatalogNavigation,
} from "@/components/catalog-picker"
import { CredentialForm, destinationTypes } from "./destination-types"
import { appDestinationsQuery, queryKeys } from "@/lib/query-options"
import { purposes, type BackupStorage, type Purpose, type Relay } from "./model"

type EditorProps = {
  initialPurpose: Purpose
  existing?: BackupStorage | undefined
  backups: readonly BackupStorage[]
  relays: readonly Relay[]
  admin: boolean
  manager: boolean
  onClose: () => void
  onAdded: (id: string) => void
}

// Display only. These entries cannot be selected, saved, or used in a Brick.
// The brand marks are from Simple Icons 11.0.0 (CC0-1.0).
const upcoming = [
  { name: "SFTP", icon: FolderKey },
  { name: "Google Drive", logo: "googledrive" },
  { name: "OneDrive", logo: "microsoftonedrive" },
  { name: "Dropbox", logo: "dropbox" },
  { name: "Azure Blob Storage", logo: "microsoftazure" },
  { name: "Google Cloud Storage", logo: "googlecloud" },
  { name: "WebDAV", icon: Globe },
  { name: "SMB", icon: Network },
] as const

type StorageType = keyof typeof destinationTypes
const types = Object.keys(destinationTypes) as StorageType[]
function supports(type: StorageType, purpose: Purpose) {
  return destinationTypes[type].purposes.some((p) => p === purpose)
}
function defaultType(purpose: Purpose) {
  const first = types.find((type) => supports(type, purpose))
  if (!first) throw new Error("No destination type supports " + purpose)
  return first
}

export function DestinationEditor({
  initialPurpose,
  existing,
  backups,
  relays,
  manager,
  admin,
  onClose,
  onAdded,
}: EditorProps) {
  const client = useQueryClient()
  const [purpose, setPurpose] = React.useState<Purpose>(
    existing ? "backup" : initialPurpose
  )
  const [type, setType] = React.useState<StorageType>(
    () => existing?.kind ?? defaultType(purpose)
  )
  const { Fields, save } = destinationTypes[type]
  const app = purpose === "app"
  const mutation = useMutation({
    gcTime: 0,
    mutationFn: async (form: FormData) => save(form, purpose, existing),
    onSuccess: async ({ id }) => {
      await client.invalidateQueries({
        queryKey: app
          ? appDestinationsQuery.queryKey
          : queryKeys.backups.storage,
      })
      showToast({ type: "success", message: "Destination verified and saved" })
      if (!existing && !app) onAdded(id)
      else onClose()
    },
  })
  const pending = mutation.isPending
  const title = existing ? "Edit " + existing.name : "New destination"
  return (
    <CatalogDialog
      title={title}
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
    >
      <CatalogLayout className="max-md:grid-rows-[auto_minmax(0,1fr)] max-md:overflow-hidden md:grid-cols-[15rem_minmax(0,1fr)] lg:grid-cols-[18rem_minmax(0,1fr)]">
        <section className="min-h-0 min-w-0 overflow-y-auto border-b border-border/60 p-2 max-md:max-h-40 max-md:pr-12 md:border-r md:border-b-0">
          <p className="type-technical-label px-2 pt-1 pb-2 text-muted-foreground max-md:sr-only">
            Destination type
          </p>
          {types
            .filter((id) => supports(id, purpose))
            .map((id) => {
              const { name, icon: Icon, detail } = destinationTypes[id]
              return (
                <CatalogChoice
                  key={id}
                  title={name}
                  detail={detail}
                  icon={<Icon className="size-5 text-primary-ink" />}
                  selected={id === type}
                  disabled={pending || !!existing}
                  onClick={() => {
                    mutation.reset()
                    setType(id)
                  }}
                />
              )
            })}
          <div className="hidden md:block">
            <h3 className="type-technical-label mt-3 border-t px-2 pt-3 pb-1 text-muted-foreground">
              Coming soon
            </h3>
            {upcoming.map((item) => (
              <CatalogChoice
                key={item.name}
                title={item.name}
                disabled
                selected={false}
                icon={
                  "icon" in item ? (
                    <item.icon className="size-5" />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="size-5 bg-current"
                      style={{
                        mask:
                          "url(/icons/" +
                          item.logo +
                          ".svg) center/contain no-repeat",
                      }}
                    />
                  )
                }
              />
            ))}
          </div>
        </section>
        <CredentialForm
          key={purpose + ":" + type}
          className="flex min-h-0 min-w-0 flex-col"
          onSave={(data) => {
            if (!pending) mutation.mutate(data)
          }}
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3 md:space-y-4 md:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 md:pr-7">
              <h2 className="truncate font-heading text-base font-semibold">
                {title}
              </h2>
              {!existing && (
                <CatalogNavigation
                  inline
                  label="Used for"
                  ariaLabel="Destination purpose"
                  kind={purpose}
                  items={purposes}
                  disabled={pending || !!existing}
                  onChange={(next) => {
                    mutation.reset()
                    setPurpose(next)
                    setType(defaultType(next))
                  }}
                />
              )}
              {existing?.deleting && (
                <p className="type-support mt-1 text-muted-foreground">
                  Update credentials, then retry deletion. The location is
                  locked.
                </p>
              )}
            </div>
            <fieldset
              disabled={pending}
              className="min-w-0 space-y-3 md:space-y-4"
            >
              <Fields
                existing={existing}
                purpose={purpose}
                backups={backups.filter((b) => b.kind === type)}
                admin={admin}
                manager={manager}
                relays={relays}
              />
            </fieldset>
          </div>
          <footer className="shrink-0 border-t bg-background/35 p-4">
            {mutation.error && (
              <p
                role="alert"
                className="mb-3 max-h-24 overflow-y-auto text-xs break-words text-destructive"
              >
                {mutation.error.message}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={onClose}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={pending || (app && !relays.length && !admin)}
              >
                {pending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Check />
                )}
                {pending ? "Verifying…" : "Verify and save"}
              </Button>
            </div>
          </footer>
        </CredentialForm>
      </CatalogLayout>
    </CatalogDialog>
  )
}
