import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Check, LoaderCircle } from "lucide-react"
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
  manager: boolean
  onClose: () => void
  onAdded: (id: string) => void
}

type StorageType = keyof typeof destinationTypes
type Selection = { type: StorageType; preset?: BackupStorage }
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
  onClose,
  onAdded,
}: EditorProps) {
  const client = useQueryClient()
  const [purpose, setPurpose] = React.useState<Purpose>(
    existing ? "backup" : initialPurpose
  )
  const [selection, setSelection] = React.useState<Selection>(() => ({
    type: existing?.kind ?? defaultType(purpose),
  }))
  const { type, preset } = selection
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
      <CatalogLayout className="max-md:grid-rows-[auto_auto_auto] md:grid-cols-[8.5rem_13.5rem_minmax(0,1fr)] lg:grid-cols-[10rem_16rem_minmax(0,1fr)]">
        <aside className="border-b border-border/60 md:border-r md:border-b-0">
          <CatalogNavigation
            label="Used for"
            ariaLabel="Destination purpose"
            kind={purpose}
            items={purposes}
            disabled={pending || !!existing}
            onChange={(next) => {
              mutation.reset()
              setPurpose(next)
              setSelection({ type: defaultType(next) })
            }}
          />
        </aside>
        <TypePicker
          purpose={purpose}
          selection={selection}
          disabled={pending || !!existing}
          backups={
            existing ? [] : backups.filter((b) => supports(b.kind, purpose))
          }
          setSelection={(next) => {
            mutation.reset()
            setSelection(next)
          }}
        />
        <CredentialForm
          key={purpose + ":" + type + ":" + (preset?.id ?? "")}
          className="flex min-w-0 flex-col max-md:min-h-max md:min-h-0"
          onSave={(data) => {
            if (!pending) mutation.mutate(data)
          }}
        >
          <div className="space-y-4 p-5 max-md:shrink-0 md:min-h-0 md:flex-1 md:overflow-y-auto">
            <div className="pr-5">
              <h2 className="truncate font-heading text-base font-semibold">
                {title}
              </h2>
              <p className="type-support mt-1 text-muted-foreground">
                {existing?.deleting
                  ? "Update credentials, then retry deletion. The location is locked."
                  : app
                    ? "The trusted Relay receives the provider key. Each App gets its own local key and storage folder."
                    : "Hearth verifies and encrypts the key. Backups use this destination only when selected."}
              </p>
            </div>
            <fieldset disabled={pending} className="min-w-0 space-y-4">
              <Fields
                existing={existing}
                purpose={purpose}
                preset={preset}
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
                disabled={pending || (app && !relays.length)}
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

function TypePicker({
  purpose,
  selection: { type, preset },
  disabled,
  backups,
  setSelection,
}: {
  purpose: Purpose
  selection: Selection
  disabled: boolean
  backups: readonly BackupStorage[]
  setSelection: (selection: Selection) => void
}) {
  return (
    <section className="min-h-0 min-w-0 border-b border-border/60 p-2 md:overflow-y-auto md:border-r md:border-b-0">
      <p className="type-technical-label px-2 pt-1 pb-2 text-muted-foreground">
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
              icon={<Icon className="size-5 text-primary-ink" />}
              detail={detail}
              selected={id === type && !preset}
              disabled={disabled}
              onClick={() => {
                setSelection({ type: id })
              }}
            />
          )
        })}
      {backups.length > 0 && (
        <>
          <p className="type-technical-label mt-3 border-t px-2 pt-3 pb-2 text-muted-foreground">
            Reuse an endpoint
          </p>
          <div className="space-y-1 max-md:max-h-32 max-md:overflow-y-auto">
            {backups.map((b) => (
              <CatalogChoice
                key={b.id}
                title={b.name}
                detail={b.endpoint}
                icon={React.createElement(destinationTypes[b.kind].icon, {
                  className: "size-5",
                })}
                selected={preset?.id === b.id}
                disabled={disabled}
                onClick={() => {
                  setSelection({ type: b.kind, preset: b })
                }}
              />
            ))}
          </div>
          <p className="type-meta p-2 text-muted-foreground">
            Copies the endpoint, region and addressing style only. Enter a
            separate key.
          </p>
        </>
      )}
    </section>
  )
}
