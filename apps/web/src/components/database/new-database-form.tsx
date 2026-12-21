import {
  BrickSetup,
  editableBrickOptions,
  BrickOptions,
} from "@/components/brick-setup"
import { instanceAliasSchema } from "@workspace/contracts/instance-alias"
import { AliasInput } from "@/components/instance-alias"
import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import type { Brick } from "@workspace/contracts/brick-recipe"
import type { DatabaseEngine } from "@workspace/contracts/database-engines"
import {
  databaseEngineHasNamedDatabase,
  databaseNameIssue,
  databaseUsernameIssue,
} from "@workspace/contracts/database-login"
import type { BrickVariableValue } from "@workspace/contracts/relay-instance"
import { LoaderCircle, Plus } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"

import type { AddableKind } from "@/components/brick-kinds"
import { OfferedBrickBrowser } from "@/components/offered-brick-browser"
import { defaultBrickVariables } from "@/lib/brick-variables"
import { databaseBricksQueryOptions } from "@/lib/query-options"

// Every way to create a database picks its Brick from the same browser and
// answers the same questions under it. What differs is around them: where
// it goes, in the form's `children`, and what submitting does.

/** What a new database is asked to be. Left out, a value is generated. */
export interface NewDatabaseValues {
  /** The Brick it runs, by its source. */
  brick: string
  alias?: string
  databaseName?: string
  /** Its Brick's type, for whatever shows the choice again. */
  engine: DatabaseEngine
  name: string
  username?: string
  /** Its Brick's answers, such as its version. */
  variables: Record<string, BrickVariableValue>
}

/** What creating one sends: everything but what its Brick already says. */
export function newDatabaseInput({
  engine: _engine,
  ...input
}: NewDatabaseValues) {
  return input
}

/** The database Bricks to pick from, over whatever `children` asks of one. */
export const DatabaseBrickBrowser = React.memo(function DatabaseBrickBrowser({
  children,
  disabled = false,
  initialBrick,
  kinds,
  onKindChange,
}: {
  /** What's asked of the Brick chosen, under its details. */
  children: (brick: Brick | null) => React.ReactNode
  disabled?: boolean
  /** The source of the Brick to open on. Without one, PostgreSQL's. */
  initialBrick?: string | undefined
  kinds?: ReadonlyArray<AddableKind>
  onKindChange?: (kind: AddableKind) => void
}) {
  const bricksQuery = useQuery(databaseBricksQueryOptions())
  const initial = React.useCallback(
    (bricks: ReadonlyArray<Brick>) =>
      bricks.find((candidate) => candidate.source === initialBrick) ??
      bricks.find((candidate) => candidate.type === "postgres"),
    [initialBrick]
  )
  return (
    <OfferedBrickBrowser
      bricks={bricksQuery.data}
      disabled={disabled}
      emptyMessage="No database Bricks are in your catalogs."
      error={bricksQuery.error?.message}
      initial={initial}
      resumeSource={initialBrick}
      kind="database"
      kinds={kinds}
      pending={bricksQuery.isPending}
      onKindChange={onKindChange}
    >
      {children}
    </OfferedBrickBrowser>
  )
})

/** What a new database is asked, of the Brick chosen for it. */
export function NewDatabaseForm({
  brick,
  children,
  disabled = false,
  error,
  initial,
  nameFallback,
  onClose,
  onSubmit,
  pending = false,
  submitLabel,
}: {
  brick: Brick | null
  /** Where it goes, after its own questions. */
  children?: React.ReactNode
  /** Something else keeps it from being submitted yet. */
  disabled?: boolean
  error?: string | undefined
  initial?: NewDatabaseValues | undefined
  /** Stands in for a blank name. Without one, a name is required. */
  nameFallback?: string
  onClose: () => void
  onSubmit: (values: NewDatabaseValues) => void
  pending?: boolean
  submitLabel: string
}) {
  const [alias, setAlias] = React.useState(initial?.alias ?? "")
  const [name, setName] = React.useState(initial?.name ?? "")
  // A database Brick's type is its engine.
  const engine = (brick?.type ??
    initial?.engine ??
    "postgres") as DatabaseEngine
  // The browser mounts a fresh form when the chosen Brick changes.
  const [variables, setVariables] = React.useState<
    Record<string, BrickVariableValue>
  >(() =>
    brick && initial?.brick === brick.source
      ? initial.variables
      : brick
        ? defaultBrickVariables(brick)
        : {}
  )
  const options = React.useMemo(() => editableBrickOptions(brick), [brick])
  const [databaseName, setDatabaseName] = React.useState(
    initial?.databaseName ?? ""
  )
  const [username, setUsername] = React.useState(initial?.username ?? "")
  const named = databaseEngineHasNamedDatabase(engine)
  const chosenDatabaseName = named ? databaseName.trim() : ""
  const chosenUsername = username.trim()
  const databaseNameProblem = chosenDatabaseName
    ? databaseNameIssue(engine, chosenDatabaseName)
    : null
  const usernameProblem = chosenUsername
    ? databaseUsernameIssue(engine, chosenUsername)
    : null
  const blocked =
    (!!alias && !instanceAliasSchema.safeParse(alias).success) ||
    disabled ||
    pending ||
    brick === null ||
    (nameFallback === undefined && !name.trim()) ||
    Boolean(databaseNameProblem || usernameProblem)

  const questions = (
    <BrickOptions
      fields={options}
      variables={variables}
      disabled={pending}
      setVariables={setVariables}
    />
  )

  return (
    <BrickSetup
      brick={brick}
      options={options}
      error={error}
      onClose={onClose}
      submit={
        <Button disabled={blocked} type="submit">
          {pending ? <LoaderCircle className="animate-spin" /> : <Plus />}
          {submitLabel}
        </Button>
      }
      onSubmit={(event) => {
        event.preventDefault()
        // A dialog over another form's mustn't submit that one too.
        event.stopPropagation()
        if (blocked || !brick) return
        onSubmit({
          brick: brick.source,
          engine,
          ...(alias && { alias }),
          name: name.trim(),
          variables,
          ...(chosenDatabaseName && { databaseName: chosenDatabaseName }),
          ...(chosenUsername && { username: chosenUsername }),
        })
      }}
    >
      <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
        <span>Name</span>
        <Input
          maxLength={120}
          placeholder={nameFallback || "Production data"}
          disabled={pending}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>
      <AliasInput
        value={alias}
        onChange={setAlias}
        disabled={pending}
        name={brick?.alias || name || nameFallback || "database"}
      />
      <div className="min-w-0 space-y-2">{children}</div>
      {options.length === 1 && questions}
      <div className="col-span-full min-w-0 space-y-2 border-t border-border/60 pt-3 md:pt-4">
        <p className="type-technical-label text-muted-foreground">
          Database settings
        </p>
        <div className={named ? "grid grid-cols-2 gap-3 md:gap-6" : undefined}>
          {named ? (
            <DatabaseIdentifierField
              disabled={pending}
              issue={databaseNameProblem}
              label="Database name"
              maxLength={48}
              value={databaseName}
              onChange={setDatabaseName}
            />
          ) : null}
          <DatabaseIdentifierField
            disabled={pending}
            issue={usernameProblem}
            label="Username"
            maxLength={32}
            value={username}
            onChange={setUsername}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          {named
            ? "Leave either field blank to have Kiln generate it."
            : "Kiln generates a username if left blank."}
        </p>
      </div>
      {options.length > 1 && questions}
    </BrickSetup>
  )
}

// A name inside the database engine, generated unless one is given.
function DatabaseIdentifierField({
  disabled,
  issue,
  label,
  maxLength,
  onChange,
  value,
}: {
  disabled: boolean
  issue: string | null
  label: string
  maxLength: number
  onChange: (value: string) => void
  value: string
}) {
  return (
    <label className="block min-w-0 space-y-1.5 text-xs font-medium text-muted-foreground">
      <span>{label}</span>
      <Input
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        aria-invalid={Boolean(issue)}
        className="font-mono"
        disabled={disabled}
        maxLength={maxLength}
        placeholder="Generated"
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {issue ? (
        <span className="block font-normal text-destructive">{issue}</span>
      ) : null}
    </label>
  )
}
