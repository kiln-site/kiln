import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { ChevronRight, LoaderCircle, Plus } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { cn } from "@workspace/ui/lib/utils"

import {
  DataTableToolbar,
  DataTableWorkspace,
} from "@/components/data-table-workspace"
import { InfoCopyValue, InfoPage } from "@/components/info-page"
import { InfraSyncButton } from "@/components/infra-sync-button"
import type { DataTableSearchStore } from "@/lib/data-table-search"
import { relaysQueryOptions } from "@/lib/query-options"

// An instance's Network page, whatever kind it is: one Routes table, every
// way it's reached as a row, beside a rail of the networks it's on. Routes
// are addresses; the rail's are memberships, which is why they aren't rows.

/** What a change waits on before it takes effect: a restart, or a deploy. */
export interface RouteApply {
  disabled: boolean
  icon: React.ReactNode
  label: string
  pending: boolean
  onClick: () => void
}

export function NetworkPage({
  apply,
  canAdd,
  children,
  rail,
  searchStore,
  table,
  toolbarExtra,
  onAdd,
  onSync,
}: {
  apply: RouteApply | null
  canAdd: boolean
  /** Its dialogs. */
  children?: React.ReactNode
  rail: React.ReactNode
  searchStore: DataTableSearchStore
  table: React.ReactNode
  /** Beside Add route, such as copying a database's connection URL. */
  toolbarExtra?: React.ReactNode
  onAdd: () => void
  onSync: () => Promise<unknown>
}) {
  return (
    <InfoPage rail={rail}>
      {/* It takes its rows' height here, where the page scrolls. */}
      <DataTableWorkspace
        className="flex-none"
        toolbar={
          <RoutesToolbar
            apply={apply}
            canAdd={canAdd}
            extra={toolbarExtra}
            searchStore={searchStore}
            onAdd={onAdd}
            onSync={onSync}
          />
        }
      >
        {table}
      </DataTableWorkspace>
      {children}
    </InfoPage>
  )
}

const RoutesToolbar = React.memo(function RoutesToolbar({
  apply,
  canAdd,
  extra,
  searchStore,
  onAdd,
  onSync,
}: {
  apply: RouteApply | null
  canAdd: boolean
  extra?: React.ReactNode
  searchStore: DataTableSearchStore
  onAdd: () => void
  onSync: () => Promise<unknown>
}) {
  return (
    <DataTableToolbar
      actions={
        <>
          {extra}
          {apply ? (
            <Button
              disabled={apply.disabled || apply.pending}
              type="button"
              variant="outline"
              onClick={apply.onClick}
            >
              {apply.pending ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                apply.icon
              )}
              {apply.label}
            </Button>
          ) : null}
          {canAdd ? (
            <Button type="button" onClick={onAdd}>
              <Plus /> Add route
            </Button>
          ) : null}
        </>
      }
      leading={<InfraSyncButton label="Sync routes" sync={onSync} />}
      search={{
        ariaLabel: "Search routes",
        closeMobileWhenEmpty: true,
        id: "route-search",
        placeholder: "Search routes",
        store: searchStore,
      }}
    />
  )
})

export function RailCard({
  action,
  children,
  icon,
  title,
}: {
  action?: React.ReactNode
  children: React.ReactNode
  icon: React.ReactNode
  title: string
}) {
  const count = React.Children.toArray(children).length
  return (
    <section className="mt-6 border bg-background/45 first:mt-0">
      <div
        className={cn(
          "flex min-h-10 items-center gap-2 px-3 py-1.5",
          count > 0 && "border-b"
        )}
      >
        <h3 className="flex min-w-0 items-center gap-2 text-[0.8125rem] font-semibold [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground">
          {icon}
          <span className="truncate">{title}</span>
        </h3>
        {action ? (
          <div className="ml-auto flex shrink-0 items-center">{action}</div>
        ) : null}
      </div>
      {count > 0 ? (
        <ul className="divide-y divide-border/60">{children}</ul>
      ) : null}
    </section>
  )
}

export function RailItem({
  action,
  leading,
  name,
  note,
  value,
}: {
  action?: React.ReactNode
  leading: React.ReactNode
  name: string
  /** Shown in place of a value there's nothing to copy for. */
  note?: string
  /** What it's reached at there, to copy. */
  value?: string
}) {
  return (
    <li className="flex min-w-0 items-center gap-2.5 py-2 pr-1.5 pl-3">
      <span className="flex w-4 shrink-0 justify-center text-muted-foreground [&_svg]:size-3.5">
        {leading}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[0.8125rem] font-medium">{name}</p>
        {value ? (
          <InfoCopyValue
            className="text-muted-foreground"
            label="address"
            value={value}
          />
        ) : note ? (
          <p className="type-meta truncate text-muted-foreground">{note}</p>
        ) : null}
      </div>
      {action}
    </li>
  )
}

export function RailIconButton({
  children,
  disabled = false,
  label,
  onClick,
}: {
  children: React.ReactNode
  disabled?: boolean
  label: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={label}
          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive light:hover:bg-destructive/20"
          disabled={disabled}
          size="icon-sm"
          type="button"
          variant="ghost"
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

/** A card's add button, which gets its click from the picker it opens. */
export const RailAddButton = React.forwardRef<
  HTMLButtonElement,
  Omit<React.ComponentPropsWithoutRef<typeof Button>, "children"> & {
    label: string
  }
>(function RailAddButton({ label, ...props }, ref) {
  return (
    <Button
      ref={ref}
      aria-label={label}
      className="-mr-1.5"
      size="icon-sm"
      title={label}
      type="button"
      variant="ghost"
      {...props}
    >
      <Plus />
    </Button>
  )
})

/**
 * The Relay an instance runs on, in its Network card: a link to the Relay's
 * own page for whoever can open it.
 */
export function RelayLink({
  name,
  relayId,
}: {
  name: string
  relayId: string
}) {
  const select = React.useCallback(
    (relays: ReadonlyArray<{ id: string }>) =>
      relays.some((relay) => relay.id === relayId),
    [relayId]
  )
  const { data: visible = false } = useQuery({
    ...relaysQueryOptions(),
    select,
  })
  if (!visible) return <span className="truncate">{name}</span>
  return (
    <Link
      className="group flex min-w-0 items-center gap-1 transition-colors hover:text-primary-ink"
      params={{ relayId }}
      to="/relay/$relayId"
    >
      <span className="truncate">{name}</span>
      {/* The arrow the rail's other links end in. */}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/70 transition-transform group-hover:translate-x-0.5 light:text-muted-foreground/85" />
    </Link>
  )
}

/** Asks before something is taken away. */
export function ConfirmDialog({
  action,
  children,
  error,
  pending,
  title,
  onConfirm,
  onOpenChange,
}: {
  /** The button that goes ahead, such as "Remove port". */
  action: string
  children: React.ReactNode
  error: string | null
  pending: boolean
  title: string
  onConfirm: () => void
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{children}</DialogDescription>
        </DialogHeader>
        {error ? (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <DialogFooter>
          <DialogClose
            render={
              <Button disabled={pending} type="button" variant="outline" />
            }
          >
            Cancel
          </DialogClose>
          <Button
            disabled={pending}
            type="button"
            variant="destructive"
            onClick={onConfirm}
          >
            {pending ? <LoaderCircle className="animate-spin" /> : null}
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
