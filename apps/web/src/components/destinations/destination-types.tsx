import * as React from "react"
import { Cloud, LockKeyhole } from "lucide-react"
import type { AppStorage, BackupStorage, Relay, Purpose } from "./model"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { Switch } from "@workspace/ui/components/switch"
import { defaultAppStorageRoot } from "@/lib/app-destination"
import { notALoginField } from "@/lib/not-a-login-field"
import { createAppDestination } from "@/server/app-destinations"
import { saveBackupStorage } from "@/server/backup-storage"

type FieldProps = {
  manager: boolean
  relays: readonly Relay[]
  existing?: BackupStorage | undefined
  purpose: Purpose
  preset: BackupStorage | undefined
}

// A storage type describes a protocol. Provider names and saved endpoints
// are conveniences for that type, never another kind of credential.
export const destinationTypes = {
  s3: {
    name: "S3 compatible",
    icon: Cloud,
    detail: "Amazon S3, B2, R2",
    Fields: S3Fields,
    save: saveS3,
    purposes: ["app", "backup"],
  },
} as const satisfies Record<
  (BackupStorage | AppStorage)["kind"],
  {
    name: string
    icon: typeof Cloud
    detail: string
    purposes: readonly Purpose[]
    Fields: React.ComponentType<FieldProps>
    save: (
      form: FormData,
      purpose: Purpose,
      existing?: BackupStorage
    ) => Promise<{ id: string }>
  }
>

type Connection = {
  name: string
  endpoint: string
  region: string
  bucket: string
  objectPrefix: string
  accessKeyId: string
  secretAccessKey: string
  allowPrivateNetwork: boolean
  forcePathStyle: boolean
}

function readConnection(form: FormData): Connection {
  const text = (name: string) => String(form.get(name) ?? "")
  return {
    name: text("name").trim(),
    endpoint: text("endpoint").trim(),
    region: text("region").trim(),
    bucket: text("bucket").trim(),
    objectPrefix: text("objectPrefix").trim(),
    accessKeyId: text("accessKeyId").trim(),
    secretAccessKey: text("secretAccessKey"),
    allowPrivateNetwork: form.has("allowPrivateNetwork"),
    forcePathStyle: form.has("forcePathStyle"),
  }
}

// Saved endpoints provide only addressing defaults. Never reuse a key or
// a backup's location for an App, even when the same account owns both.
function saveS3(form: FormData, purpose: Purpose, existing?: BackupStorage) {
  const { accessKeyId, secretAccessKey, ...connection } = readConnection(form)
  if (purpose === "app")
    return createAppDestination({
      data: {
        ...connection,
        kind: "s3",
        accessKeyId,
        secretAccessKey,
        relayId: String(form.get("relayId") ?? ""),
        objectPrefix: connection.objectPrefix || defaultAppStorageRoot,
      },
    })
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
    throw new Error(
      "Enter both credentials or leave both blank to keep the saved key."
    )
  return saveBackupStorage({
    data: {
      ...connection,
      ...(existing ? { id: existing.id } : {}),
      ...(accessKeyId ? { accessKeyId, secretAccessKey } : {}),
      platform: existing ? existing.ownerUserId === null : form.has("platform"),
      enabled: form.has("enabled"),
      ...(existing?.deleting
        ? {
            endpoint: existing.endpoint,
            bucket: existing.bucket,
            objectPrefix: existing.objectPrefix,
            region: existing.region,
            forcePathStyle: existing.forcePathStyle,
          }
        : {}),
    },
  })
}

function S3Fields({ purpose, existing, preset, manager, relays }: FieldProps) {
  const app = purpose === "app"
  const defaults = existing ?? preset
  const locked = !!existing?.deleting
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={app ? "" : "sm:col-span-2"}>
          <FieldName>Name</FieldName>
          <Input
            {...notALoginField}
            name="name"
            required
            maxLength={app ? 100 : 120}
            defaultValue={existing?.name}
            placeholder={app ? "Observability" : "Daily backups"}
          />
        </label>
        {app && (
          <label>
            <FieldName>Trusted Relay</FieldName>
            <Select name="relayId" required>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Select a Relay" />
              </SelectTrigger>
              <SelectContent>
                {relays.map((r) => (
                  <SelectItem key={r.relayId} value={r.relayId}>
                    {r.relayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        )}
        {app && !relays.length && (
          <p className="text-xs text-muted-foreground sm:col-span-2">
            You need App management access on a Relay to add this destination.
          </p>
        )}
        <label className="sm:col-span-2">
          <FieldName>HTTPS endpoint</FieldName>
          <Input
            name="endpoint"
            type="url"
            required
            disabled={locked}
            defaultValue={defaults?.endpoint}
            placeholder="https://s3.example.com"
          />
        </label>
        <label>
          <FieldName>Bucket</FieldName>
          <Input
            name="bucket"
            required
            disabled={locked}
            defaultValue={existing?.bucket}
            placeholder="my-bucket"
          />
        </label>
        <label>
          <FieldName>Region</FieldName>
          <Input
            name="region"
            required
            disabled={locked}
            defaultValue={defaults?.region ?? (app ? "us-east-1" : "")}
            placeholder="us-east-1"
          />
        </label>
        {!app && (
          <label className="sm:col-span-2">
            <FieldName>Object prefix</FieldName>
            <Input
              name="objectPrefix"
              maxLength={512}
              disabled={locked}
              defaultValue={existing?.objectPrefix}
              placeholder="kiln/backups"
            />
          </label>
        )}
      </div>
      <CredentialFields optional={!!existing} />
      {app && (
        <p className="type-meta text-muted-foreground">
          Use a key restricted to the App root. Keep backups outside it and
          check bucket retention and replication.
        </p>
      )}
      <ConnectionOptions
        purpose={purpose}
        existing={existing}
        preset={preset}
        manager={manager}
      />
      {app && (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium">
            Advanced storage settings
          </summary>
          <label className="mt-3 block">
            <FieldName>Root folder</FieldName>
            <Input
              name="objectPrefix"
              maxLength={190}
              defaultValue={defaultAppStorageRoot}
            />
          </label>
          <p className="type-meta mt-1 text-muted-foreground">
            Enter the folder your key can access, without a trailing slash.
          </p>
        </details>
      )}
    </>
  )
}

function ConnectionOptions({
  purpose,
  existing,
  preset,
  manager,
}: Omit<FieldProps, "relays">) {
  const app = purpose === "app"
  const defaults = existing ?? preset
  const locked = !!existing?.deleting
  return (
    <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
      {!app && (
        <Toggle
          name="enabled"
          label="Enable backups"
          defaultChecked={existing?.enabled ?? true}
        />
      )}
      {!app && manager && (
        <Toggle
          name="platform"
          label="Share with all users"
          disabled={!!existing}
          defaultChecked={existing?.ownerUserId === null}
        />
      )}
      <Toggle
        name="forcePathStyle"
        label="Path-style URLs"
        defaultChecked={defaults?.forcePathStyle ?? app}
        disabled={locked}
      />
      {manager && (
        <Toggle
          name="allowPrivateNetwork"
          label="Allow private network"
          defaultChecked={existing?.allowPrivateNetwork ?? false}
        />
      )}
    </div>
  )
}

function FieldName({ children }: { children: React.ReactNode }) {
  return (
    <span className="mb-1.5 flex items-center gap-1.5 text-xs font-medium">
      {children}
    </span>
  )
}

// Preserve the form on failed verification so the user can correct one field.
// Native form actions reset uncontrolled inputs when the action returns.
export function CredentialForm({
  children,
  className,
  onSave,
}: {
  children: React.ReactNode
  className: string
  onSave: (data: FormData) => void
}) {
  return (
    <form
      method="post"
      className={className}
      onSubmit={(event) => {
        event.preventDefault()
        onSave(new FormData(event.currentTarget))
      }}
    >
      {children}
    </form>
  )
}

export function CredentialFields({ optional = false }: { optional?: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(
        [
          ["accessKeyId", "Access key ID"],
          ["secretAccessKey", "Secret access key"],
        ] as const
      ).map(([name, label]) => (
        <label key={name}>
          <FieldName>
            <LockKeyhole className="size-3 text-muted-foreground" />
            {label}
          </FieldName>
          <Input
            {...notALoginField}
            type="password"
            name={name}
            required={!optional}
            placeholder={optional ? "Blank keeps current key" : ""}
          />
        </label>
      ))}
    </div>
  )
}

function Toggle({
  name,
  label,
  defaultChecked,
  disabled,
}: {
  name: string
  label: string
  defaultChecked: boolean
  disabled?: boolean
}) {
  const [active, setActive] = React.useState(defaultChecked)
  return (
    <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
      {label}
      <Switch
        checked={active}
        onCheckedChange={setActive}
        disabled={disabled}
        aria-label={label}
      />
      {active && <input type="hidden" name={name} value="on" />}
    </label>
  )
}
