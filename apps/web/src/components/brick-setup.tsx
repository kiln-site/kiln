import * as React from "react"
import { Check, CircleAlert, Search, Tag, X } from "lucide-react"
import {
  brickKeywords,
  brickInputs,
  type Brick,
  type BrickInput,
} from "@workspace/contracts/brick-recipe"
import type { BrickVariableValue } from "@workspace/contracts/relay-instance"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@workspace/ui/components/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { cn } from "@workspace/ui/lib/utils"
import { normalizeArchitecture } from "@/lib/architecture"
import { BrickVariableField } from "./brick-variable-fields"
import { updateBrickVariable } from "@/lib/brick-variables"
import { CatalogActions } from "./catalog-picker"

const PLATFORM_ARCHITECTURES = ["amd64", "arm64"] as const

const ArchitectureTag = React.memo(function ArchitectureTag({
  architecture,
  supported,
}: {
  architecture: string
  supported: boolean
}) {
  return (
    <span
      className={cn(
        "type-meta inline-flex h-5 shrink-0 items-center gap-0.5 rounded-md border px-1 font-mono font-semibold",
        supported
          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 light:bg-emerald-500/20"
          : "border-destructive/30 bg-destructive/10 text-destructive light:bg-destructive/20"
      )}
    >
      {supported ? (
        <Check className="size-2.5 shrink-0" />
      ) : (
        <X className="size-2.5 shrink-0" />
      )}
      {architecture}
    </span>
  )
})

function Keyword({ keyword }: { keyword: string }) {
  return (
    <Badge
      variant="outline"
      className="type-meta h-5 min-w-0 shrink px-1.5 font-mono text-muted-foreground"
    >
      <span className="truncate">{keyword}</span>
    </Badge>
  )
}

function BrickKeywords({ keywords }: { keywords: readonly string[] }) {
  const row = React.useRef<HTMLDivElement>(null)
  const [visible, setVisible] = React.useState(keywords.length)

  React.useLayoutEffect(() => {
    const list = row.current
    const container = list?.parentElement
    if (!list || !container) return

    // Each badge carries a hidden count for the case where it's the last
    // visible one. Measure the complete row even while showing a shorter one.
    const fit = () => {
      const edge = container.getBoundingClientRect().right
      let fitting = 0
      for (const [index, item] of Array.from(list.children).entries()) {
        const end = item.lastElementChild ?? item
        if (end.getBoundingClientRect().right <= edge) fitting = index + 1
      }
      setVisible(fitting)
    }
    const observer = new ResizeObserver(fit)
    observer.observe(container)
    observer.observe(list)
    fit()
    return () => observer.disconnect()
  }, [keywords])

  const overflow = visible < keywords.length
  const count = Math.max(1, visible)
  return (
    <div className="type-meta relative min-w-0 overflow-hidden font-mono text-muted-foreground">
      <div
        ref={row}
        aria-hidden={overflow}
        className={cn("flex w-max gap-1.5", overflow && "invisible")}
      >
        {keywords.map((keyword, index) => (
          <span key={keyword} className="relative flex">
            <Keyword keyword={keyword} />
            {index < keywords.length - 1 && (
              <span
                aria-hidden
                className="invisible absolute left-full pl-1.5 whitespace-nowrap"
              >
                … +{keywords.length - index - 1}
              </span>
            )}
          </span>
        ))}
      </div>
      {overflow && (
        <Popover>
          <PopoverTrigger
            type="button"
            aria-label={
              keywords.length === 1
                ? "Show full Brick keyword"
                : `Show all ${keywords.length} Brick keywords`
            }
            className="absolute inset-0 flex cursor-pointer items-center gap-1.5 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {keywords.slice(0, count).map((keyword) => (
              <Keyword key={keyword} keyword={keyword} />
            ))}
            {count < keywords.length && (
              <span className="shrink-0 whitespace-nowrap">
                {visible > 0 && "… "}+{keywords.length - count}
              </span>
            )}
          </PopoverTrigger>
          <PopoverContent
            aria-label="Brick keywords"
            collisionPadding={12}
            className="type-meta flex max-h-[50dvh] max-w-[calc(100vw-2rem)] flex-wrap gap-1.5 overflow-y-auto font-mono"
          >
            {keywords.map((keyword) => (
              <Badge
                key={keyword}
                variant="outline"
                className="h-auto max-w-full break-all whitespace-normal"
              >
                {keyword}
              </Badge>
            ))}
          </PopoverContent>
        </Popover>
      )}
    </div>
  )
}

export const BrickMetadata = React.memo(function BrickMetadata({
  brick,
}: {
  brick: Brick
}) {
  const keywords = [...new Set(brickKeywords(brick))]
  const supported = new Set(
    (brick.metadata.platforms ?? PLATFORM_ARCHITECTURES).map(
      normalizeArchitecture
    )
  )
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {PLATFORM_ARCHITECTURES.map((architecture) => (
        <ArchitectureTag
          key={architecture}
          architecture={architecture}
          supported={supported.has(architecture)}
        />
      ))}
      {keywords.length > 0 && <BrickKeywords keywords={keywords} />}
    </div>
  )
})

// Generated secrets and destination pickers have no editable recipe field.
export function editableBrickOptions(brick: Brick | null) {
  return brick
    ? brickInputs(brick).filter(
        (input) =>
          !input.destination && !(input.type === "secret" && input.generate)
      )
    : []
}

type Answers = Record<string, BrickVariableValue>
type SetAnswers = React.Dispatch<React.SetStateAction<Answers>>

// Pass each option just its own value so typing doesn't re-render the list.
const Option = React.memo(function Option({
  field,
  value,
  disabled,
  setVariables,
}: {
  field: BrickInput
  value: BrickVariableValue | undefined
  disabled: boolean
  setVariables: SetAnswers
}) {
  return (
    <div
      className="min-w-0 [overflow-wrap:anywhere]"
      data-brick-option={field.key}
    >
      <BrickVariableField
        definition={field}
        disabled={disabled}
        name={field.key}
        value={value}
        onChange={(next) =>
          setVariables((current) =>
            updateBrickVariable(current, field.key, next)
          )
        }
      />
    </div>
  )
})

export function BrickOptions({
  fields,
  variables,
  disabled,
  setVariables,
}: {
  fields: ReadonlyArray<BrickInput>
  variables: Answers
  disabled: boolean
  setVariables: SetAnswers
}) {
  if (!fields.length) return null
  const inputs = fields.map((field) => (
    <Option
      key={field.key}
      field={field}
      value={variables[field.key]}
      disabled={disabled}
      setVariables={setVariables}
    />
  ))
  if (fields.length === 1) return inputs
  return (
    <section className="col-span-full min-w-0 space-y-3 border-t border-border/60 pt-4">
      <h4 className="type-technical-label text-muted-foreground">
        Brick options ({fields.length})
      </h4>
      <div className="grid items-start gap-3 md:grid-cols-2 md:gap-x-6 md:gap-y-4">
        {inputs}
      </div>
    </section>
  )
}

function DefaultTags({ brick }: { brick: Brick }) {
  const defaults = [
    { label: brick.group ? "All members" : "Default tags", tags: brick.tags },
    ...Object.entries(brick.group?.members ?? {}).map(([label, member]) => ({
      label,
      tags: member.tags,
    })),
  ]
  return defaults.map(({ label, tags }) =>
    tags?.length ? (
      <p key={label} className="mb-3 flex min-w-0 items-start gap-1.5 text-xs">
        <Tag className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 text-muted-foreground">{label}</span>
        <span className="break-words">{tags.join(", ")}</span>
      </p>
    ) : null
  )
}

/** Only the fields scroll when a recipe needs more space than the dialog. */
export function BrickSetup({
  brick,
  showDefaults = true,
  options,
  children,
  error,
  onClose,
  submit,
  onSubmit,
}: {
  brick: Brick | null
  showDefaults?: boolean
  options?: ReadonlyArray<BrickInput>
  children: React.ReactNode
  error: string | null | undefined
  onClose: () => void
  submit: React.ReactNode
  onSubmit: React.FormEventHandler<HTMLFormElement>
}) {
  const body = React.useRef<HTMLDivElement>(null)
  return (
    <form className="flex min-h-0 flex-1 flex-col" onSubmit={onSubmit}>
      <div
        ref={body}
        className="relative min-h-0 flex-1 scroll-py-4 overflow-y-auto overscroll-contain px-4 pb-4 md:px-5 md:pb-5"
      >
        {brick && (
          <div className="mb-3 flex items-center justify-between gap-4 border-b border-border/60 py-2 md:mb-4 md:py-3">
            <p className="hidden min-w-0 flex-1 text-xs leading-relaxed [overflow-wrap:anywhere] text-muted-foreground md:block">
              {brick.metadata.summary}
            </p>
            <div className="min-w-0 md:max-w-[55%]">
              <BrickMetadata brick={brick} />
            </div>
          </div>
        )}
        {brick && showDefaults && <DefaultTags brick={brick} />}
        <div className="grid items-start gap-3 md:grid-cols-2 md:gap-x-6 md:gap-y-4">
          {children}
        </div>
      </div>
      {error && (
        <div
          role="alert"
          className="flex max-h-24 shrink-0 items-start gap-2 overflow-y-auto border-t border-destructive/30 bg-destructive/8 px-4 py-2 text-xs break-words text-destructive light:bg-destructive/16"
        >
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          {error}
        </div>
      )}
      <CatalogActions>
        {options && options.length > 0 && (
          <FindOption fields={options} body={body} />
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          Cancel
        </Button>
        {submit}
      </CatalogActions>
    </form>
  )
}

// Jump to the actual control so required inputs stay mounted and reachable.
const FindOption = React.memo(function FindOption({
  fields,
  body,
}: {
  fields: ReadonlyArray<BrickInput>
  body: React.RefObject<HTMLDivElement | null>
}) {
  const [overflowing, setOverflowing] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  const target = React.useRef<HTMLElement | null>(null)

  React.useEffect(() => {
    const scroller = body.current
    if (!scroller) return
    const observer = new ResizeObserver(() => {
      const overflow = scroller.scrollHeight > scroller.clientHeight
      setOverflowing(overflow)
      if (!overflow) setOpen(false)
    })
    // Both the available space and the height of the questions can change.
    observer.observe(scroller)
    for (const child of scroller.children) observer.observe(child)
    return () => observer.disconnect()
  }, [body])

  if (!overflowing) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="mr-auto min-w-0"
          aria-label="Find option"
        >
          <Search />
          <span className="max-[370px]:sr-only">Find option</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="w-[min(22rem,calc(100vw-3rem))] p-0"
        onCloseAutoFocus={(event) => {
          const field = target.current
          if (!field) return
          target.current = null
          event.preventDefault()
          field.scrollIntoView({ block: "center" })
          field.focus({ preventScroll: true })
        }}
      >
        <Command>
          <CommandInput placeholder="Find an option by name or key…" />
          <CommandList className="max-h-[min(40dvh,18rem)]">
            <CommandEmpty>No matching options.</CommandEmpty>
            {fields.map((field) => (
              <CommandItem
                key={field.key}
                value={field.key}
                keywords={[field.label]}
                onSelect={() => {
                  target.current =
                    body.current?.querySelector<HTMLElement>(
                      `[data-brick-option="${CSS.escape(field.key)}"] :is(input, textarea, button[role=combobox])`
                    ) ?? null
                  setOpen(false)
                }}
              >
                <span className="truncate">{field.label}</span>
                <span className="type-meta ml-auto truncate font-mono text-muted-foreground">
                  {field.key}
                </span>
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
})
