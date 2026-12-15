import * as React from "react"
import { FileCode2, TriangleAlert } from "lucide-react"

import { cn } from "@workspace/ui/lib/utils"

import { shortCommit } from "@/components/app/app-deployment-presentation"
import type { KilnFilePreview } from "@/server/kiln-file-install.server"

// The Kiln file found in the repository a new App deploys from: what to do
// with it, and what it sets when it's used.

/** How a new App takes its repository's Kiln file, or that it doesn't. */
export type KilnFileChoice = "follow" | "init" | "ignore"

const choices = [
  {
    description: "Each deploy reads it again; what it sets stays the file's.",
    id: "follow",
    label: "Follow",
  },
  {
    description:
      "Set the App up from the file now. After that, change settings in Hearth.",
    id: "init",
    label: "Initialize",
  },
  {
    description: "Deploy the Dockerfile or Compose file as before.",
    id: "ignore",
    label: "Ignore",
  },
] as const satisfies ReadonlyArray<{
  description: string
  id: KilnFileChoice
  label: string
}>

type KilnFileReads = NonNullable<KilnFilePreview["reads"]>

export const AddAppKilnFile = React.memo(function AddAppKilnFile({
  choice,
  disabled,
  preview,
  onChoice,
}: {
  /** What's chosen, which is to ignore a file that can't be installed. */
  choice: KilnFileChoice
  disabled: boolean
  preview: KilnFilePreview
  onChoice: (choice: KilnFileChoice) => void
}) {
  const usable = preview.problem === null && preview.reads !== null
  return (
    <div className="space-y-2.5 rounded-lg border border-border/70 p-3">
      <p className="flex min-w-0 items-center gap-2 text-xs">
        <FileCode2
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <span className="shrink-0 font-medium">Kiln file</span>
        <span className="truncate font-mono">{preview.path}</span>
        <span
          className="ml-auto shrink-0 font-mono text-muted-foreground"
          title={preview.commit.message}
        >
          {shortCommit(preview.commit.sha)}
        </span>
      </p>
      {preview.problem ? (
        <KilnFileNotice>{preview.problem}</KilnFileNotice>
      ) : null}
      <div
        role="radiogroup"
        aria-label={`What to do with ${preview.path}`}
        className="grid gap-1.5"
      >
        {choices.map((option) => (
          <button
            key={option.id}
            role="radio"
            aria-checked={choice === option.id}
            className={cn(
              "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-lg border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
              choice === option.id
                ? "border-primary/60 bg-primary/10"
                : "border-border/70 hover:bg-muted/40"
            )}
            disabled={disabled || (!usable && option.id !== "ignore")}
            type="button"
            onClick={() => onChoice(option.id)}
          >
            <span className="text-[0.8125rem] font-medium">{option.label}</span>
            <span className="text-xs text-muted-foreground">
              {option.description}
            </span>
          </button>
        ))}
      </div>
      {choice !== "ignore" && preview.reads ? (
        <KilnFileReadsList reads={preview.reads} />
      ) : null}
    </div>
  )
})

// What the file sets, a row for each setting. Paths and names read as
// code; what Hearth says of it doesn't.
function KilnFileReadsList({ reads }: { reads: KilnFileReads }) {
  const rows: ReadonlyArray<{
    label: string
    plain?: boolean
    values: ReadonlyArray<string>
  }> = [
    { label: "Builds", values: [reads.buildPath] },
    {
      label: "Sets",
      plain: true,
      values: [
        ...(reads.command ? ["its start command"] : []),
        ...(reads.healthcheck ? ["its health check"] : []),
        ...(reads.limits ? ["its limits"] : []),
      ],
    },
    { label: "App tags", values: reads.tags },
    { label: "Variables", values: reads.environment },
    {
      label: "Mounts",
      values: reads.mounts.map(({ path, what }) => `${path} ← ${what}`),
    },
    { label: "Publishes", values: reads.ports },
    { label: "Routes", values: reads.routes },
  ]
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-t border-border/60 pt-2.5 text-xs">
      {rows.map(({ label, plain, values }) =>
        values.length === 0 ? null : (
          <React.Fragment key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={cn("min-w-0 break-words", !plain && "font-mono")}>
              {values.join(", ")}
            </dd>
          </React.Fragment>
        )
      )}
    </dl>
  )
}

/** Something about a Kiln file that needs seeing to, said as a warning. */
export function KilnFileNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-amber-400/30 bg-amber-400/8 px-3 py-2 text-xs leading-relaxed text-amber-200 light:bg-amber-400/16 light:text-amber-800">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  )
}
