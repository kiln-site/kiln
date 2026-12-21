import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { memberInstanceName } from "@workspace/contracts/brick-recipe"
import type { DatabaseEngine } from "@workspace/contracts/database-engines"

import { Switch } from "@workspace/ui/components/switch"

import {
  ChosenDatabase,
  connectableOn,
  databaseItem,
} from "@/components/app/app-database-fields"
import { engineLabel } from "@/components/database/database-presentation"
import { DatabaseKindIcon } from "@/components/instance-kind-icon"
import {
  InstancePickerField,
  PickerPlaceholder,
} from "@/components/instance-picker-field"
import {
  InstancePickerContent,
  InstancePickerHeaderAction,
  type InstancePickerItem,
} from "@/components/instance-picker"
import { managedDatabaseDirectoryQueryOptions } from "@/lib/query-options"
import type { KilnFilePreview } from "@/server/kiln-file-install.server"

// The databases a new App's Kiln file names: each a new one, made with the
// App, or one already on its Relay of the same engine. Those made can be
// kept with the App in a group.

type KilnFileDatabase = NonNullable<
  KilnFilePreview["reads"]
>["databases"][number]

/** A database already on the Relay, chosen for one the file names. */
export interface ChosenKilnDatabase {
  engine: DatabaseEngine
  id: string
  name: string
}

/** What each database the file names is, by its key: new unless chosen. */
export type KilnDatabaseChoices = Readonly<Record<string, ChosenKilnDatabase>>

export const AddAppKilnDatabases = React.memo(function AddAppKilnDatabases({
  appName,
  chosen,
  databases,
  disabled,
  group,
  onChoose,
  onGroup,
  relayId,
}: {
  appName: string
  chosen: KilnDatabaseChoices
  databases: ReadonlyArray<KilnFileDatabase>
  disabled: boolean
  /** Whether the App and the databases made with it are kept as a group. */
  group: boolean
  onChoose: (key: string, database: ChosenKilnDatabase | null) => void
  onGroup: (group: boolean) => void
  relayId: string
}) {
  const selectConnectable = React.useMemo(
    () => connectableOn(relayId),
    [relayId]
  )
  const { data: connectable } = useQuery({
    ...managedDatabaseDirectoryQueryOptions(),
    select: selectConnectable,
  })
  const made = databases.filter(({ key }) => !chosen[key])
  return (
    <div className="space-y-3">
      {databases.map((database) => (
        <KilnDatabaseField
          key={database.key}
          appName={appName}
          chosen={chosen[database.key] ?? null}
          connectable={connectable}
          database={database}
          disabled={disabled}
          // A new one takes the App's name when it's the only one made.
          madeAlone={made.length === 1}
          relayId={relayId}
          onChoose={onChoose}
        />
      ))}
      {made.length > 0 ? (
        <label className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-background/35 p-3">
          <span>
            <span className="block text-xs font-semibold">
              Put them in a group
            </span>
            <span className="type-meta mt-0.5 block text-muted-foreground">
              The App and the {made.length === 1 ? "database" : "databases"}{" "}
              made with it, in a group named {appName || "after it"}
            </span>
          </span>
          <Switch
            aria-label="Put them in a group"
            checked={group}
            disabled={disabled}
            onCheckedChange={onGroup}
          />
        </label>
      ) : null}
    </div>
  )
})

type Connectable = ReturnType<ReturnType<typeof connectableOn>>

function KilnDatabaseField({
  appName,
  chosen,
  connectable,
  database,
  disabled,
  madeAlone,
  onChoose,
  relayId,
}: {
  appName: string
  chosen: ChosenKilnDatabase | null
  connectable: Connectable | undefined
  database: KilnFileDatabase
  disabled: boolean
  madeAlone: boolean
  onChoose: (key: string, database: ChosenKilnDatabase | null) => void
  relayId: string
}) {
  const { engine, key } = database
  const tags = chosen
    ? []
    : [...new Set([...database.tags, ...database.brickTags])]
  // Only one of the engine the file says can stand in for it.
  const same = React.useMemo(
    () => (connectable ?? []).filter((other) => other.engine === engine),
    [connectable, engine]
  )
  const items = React.useMemo(() => same.map(databaseItem), [same])
  const selectedKeys = React.useMemo(
    () => new Set(chosen ? [chosen.id] : []),
    [chosen]
  )
  // Named as it will be made, unless the name is taken by then.
  const newName = appName && memberInstanceName(appName, key, madeAlone)
  return (
    <div>
      <InstancePickerField
        disabled={disabled}
        label={`Database ${key}`}
        title="Databases"
        value={
          chosen ? (
            <ChosenDatabase database={chosen} relayId={relayId} />
          ) : (
            <PickerPlaceholder
              icon={<DatabaseKindIcon className="size-3.5" />}
              meta={`New ${engineLabel(engine)} database`}
              name={newName || "New database"}
            />
          )
        }
      >
        {(close) => (
          <InstancePickerContent
            ariaLabel="Databases"
            emptyMessage={`No ${engineLabel(engine)} databases on this Relay`}
            filterBar={false}
            header={
              <InstancePickerHeaderAction
                label={`New ${engineLabel(engine)} database`}
                selected={chosen === null}
                onClick={() => {
                  onChoose(key, null)
                  close()
                }}
              />
            }
            items={items}
            selectedKeys={selectedKeys}
            onSelect={(item: InstancePickerItem) => {
              const picked = same.find(({ id }) => id === item.key)
              if (picked) {
                onChoose(key, {
                  engine: picked.engine,
                  id: picked.id,
                  name: picked.name,
                })
              }
              close()
            }}
          />
        )}
      </InstancePickerField>
      {tags.length > 0 && (
        <p className="type-meta mt-2 break-words text-muted-foreground">
          Tags <span className="font-mono">{tags.join(", ")}</span>
        </p>
      )}
      {database.connect.length > 0 ? (
        <p className="type-meta mt-2 text-muted-foreground">
          Reached by{" "}
          <span className="font-mono">{database.connect.join(", ")}</span>
        </p>
      ) : null}
    </div>
  )
}
