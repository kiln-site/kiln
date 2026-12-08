import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import {
  databaseFlagsFromText,
  databaseFlagsIssue,
  sameDatabaseFlags,
  type DatabaseEngine,
} from "@workspace/contracts"
import { LoaderCircle, Pencil, SlidersHorizontal } from "lucide-react"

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
import { Textarea } from "@workspace/ui/components/textarea"

import {
  engineProductLabel,
  type ManagedDatabase,
} from "@/components/database/database-presentation"
import { InfoSection } from "@/components/info-page"
import { queryKeys } from "@/lib/query-options"
import { updateManagedDatabaseFlags } from "@/server/databases"

// The flags a database's server starts with, after its Brick's own, and
// the dialog that changes them. Changing them deploys it again.

type FlagsDatabase = Pick<
  ManagedDatabase,
  "engine" | "flags" | "id" | "image" | "name" | "relayId"
>

// What each engine's server is told, one argument a line, as a hint.
const examples: Record<DatabaseEngine, string> = {
  mysql:
    "--sql-mode=NO_ENGINE_SUBSTITUTION\n--character-set-server=utf8mb4\n--max-connections=200",
  mariadb: "--sql-mode=NO_ENGINE_SUBSTITUTION\n--max-connections=200",
  postgres: "-c\nmax_connections=200",
  redis: "--maxmemory\n256mb",
  valkey: "--maxmemory\n256mb",
}

export function DatabaseFlagsSection({
  available,
  canChange,
  database,
}: {
  available: boolean
  canChange: boolean
  database: FlagsDatabase
}) {
  const [open, setOpen] = React.useState(false)
  const { flags } = database
  return (
    <InfoSection
      icon={<SlidersHorizontal />}
      title="Server flags"
      content
      action={
        canChange ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!available}
            title={
              available ? undefined : "Reconnect this database's Relay first"
            }
            onClick={() => setOpen(true)}
          >
            <Pencil />
            Edit
          </Button>
        ) : null
      }
    >
      {flags.length === 0 ? (
        <p className="text-[0.8125rem] text-muted-foreground">
          {engineProductLabel(database)} starts with its defaults.
        </p>
      ) : (
        <pre className="overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre">
          {flags.join("\n")}
        </pre>
      )}
      {open ? (
        <DatabaseFlagsDialog database={database} onOpenChange={setOpen} />
      ) : null}
    </InfoSection>
  )
}

function DatabaseFlagsDialog({
  database,
  onOpenChange,
}: {
  database: FlagsDatabase
  onOpenChange: (open: boolean) => void
}) {
  const queryClient = useQueryClient()
  const [text, setText] = React.useState(() => database.flags.join("\n"))
  const flags = React.useMemo(() => databaseFlagsFromText(text), [text])
  const issue = databaseFlagsIssue(flags)
  const unchanged = sameDatabaseFlags(flags, database.flags)
  const save = useMutation({
    mutationFn: () =>
      updateManagedDatabaseFlags({
        data: {
          databaseId: database.id,
          flags,
          relayId: database.relayId,
        },
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.databases.all })
      showToast({
        message:
          flags.length === 0
            ? `${database.name} starts without flags now`
            : `${database.name} starts with its new flags`,
        type: "success",
      })
      onOpenChange(false)
    },
  })
  const id = React.useId()
  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => !save.isPending && onOpenChange(nextOpen)}
    >
      <DialogContent className="sm:max-w-lg">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (issue === null && !unchanged) save.mutate()
          }}
        >
          <DialogHeader>
            <DialogTitle>Server flags</DialogTitle>
            <DialogDescription>
              What {engineProductLabel(database)} starts with, one argument a
              line. Saving deploys it again over the same data. If it
              doesn&apos;t get ready with them, it&apos;s put back as it was.
            </DialogDescription>
          </DialogHeader>
          <label className="grid gap-1.5" htmlFor={id}>
            <span className="sr-only">Flags, one a line</span>
            <Textarea
              aria-invalid={issue !== null || undefined}
              autoFocus
              className="max-h-80 min-h-28 font-mono text-xs"
              disabled={save.isPending}
              id={id}
              placeholder={examples[database.engine]}
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
            />
          </label>
          {issue !== null ? (
            <p className="text-xs text-destructive">{issue}</p>
          ) : save.error ? (
            <p className="text-xs text-destructive">{save.error.message}</p>
          ) : (
            <p className="text-xs text-muted-foreground">
              Its port, data folder and login are Kiln&apos;s: a flag that moves
              them keeps it from getting ready.
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={save.isPending || issue !== null || unchanged}
            >
              {save.isPending ? (
                <LoaderCircle className="animate-spin" />
              ) : null}
              Save and deploy
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
