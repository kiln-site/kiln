import * as React from "react"
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import {
  CircleAlert,
  LoaderCircle,
  Lock,
  RotateCcw,
  RotateCw,
  Search,
  Server,
  X,
} from "lucide-react"
import {
  kilnSettingGroups,
  kilnSettingsByScope,
  type KilnSettingDefinition,
  type KilnSettingScope,
} from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import { cn } from "@workspace/ui/lib/utils"

import { HearthMark } from "@/components/hearth-mark"
import { KilnRestartButton } from "@/components/kiln/kiln-actions"
import { messageFrom } from "@/components/relay/relay-actions"
import { kilnSettingsQueryOptions, queryKeys } from "@/lib/query-options"
import { saveKilnSetting } from "@/server/kiln-settings"
import type {
  KilnSettingState,
  KilnSettingsRelay,
  KilnSettingsTarget,
  KilnSettingsView,
  KilnSettingWriteResult,
} from "@/server/kiln-settings.server"
import { restartRelay } from "@/server/relay-host"

// Kiln's Settings tab: every setting Hearth and its Relays read from their
// environment, which only seeds them; saved in Kiln, they're what runs
// (docs/kiln-settings.md). The rail picks whose: Hearth's, every Relay's, or
// one Relay's.

export function KilnSettingsPage({
  target,
  onTargetChange,
}: {
  target: KilnSettingsTarget
  onTargetChange: (target: KilnSettingsTarget) => void
}) {
  const query = useQuery({
    ...kilnSettingsQueryOptions(target),
    placeholderData: keepPreviousData,
  })
  const [search, setSearch] = React.useState("")
  const terms = React.useDeferredValue(search.trim().toLowerCase())
  const view = query.data
  // Shown only once it's the target's own, not the last one's kept while
  // this one loads.
  const current = view && sameTarget(view.target, target) ? view : null

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-[90rem] gap-5 px-3 pt-4 pb-10 sm:px-5 sm:pt-5 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <SettingsTargets
          relays={view?.relays ?? []}
          target={target}
          onTargetChange={onTargetChange}
        />
        <div className="flex min-w-0 flex-col gap-4">
          <SettingsHeader
            search={search}
            target={target}
            relays={view?.relays ?? []}
            onSearchChange={setSearch}
          />
          {query.isError && !current ? (
            <SettingsNotice>
              {messageFrom(query.error, "Couldn't load Kiln's settings.")}
            </SettingsNotice>
          ) : !current ? (
            <div className="grid min-h-40 place-items-center text-muted-foreground">
              <LoaderCircle className="size-4 animate-spin" />
            </div>
          ) : (
            <SettingsBody terms={terms} view={current} />
          )}
        </div>
      </div>
    </div>
  )
}

function sameTarget(left: KilnSettingsTarget, right: KilnSettingsTarget) {
  return (
    left.scope === right.scope &&
    (left.scope !== "relay" ||
      (right.scope === "relay" && left.relayId === right.relayId))
  )
}

const SettingsTargets = React.memo(function SettingsTargets({
  relays,
  target,
  onTargetChange,
}: {
  relays: ReadonlyArray<KilnSettingsRelay>
  target: KilnSettingsTarget
  onTargetChange: (target: KilnSettingsTarget) => void
}) {
  return (
    <nav
      aria-label="Whose settings"
      className="flex min-w-0 gap-1 overflow-x-auto pb-1 lg:sticky lg:top-0 lg:flex-col lg:self-start lg:overflow-visible lg:pb-0"
    >
      <TargetButton
        active={target.scope === "hearth"}
        icon={<HearthMark className="size-4" />}
        label="Hearth"
        onClick={() => onTargetChange({ scope: "hearth" })}
      />
      <p className="type-technical-label mt-3 mb-1 hidden px-2 text-muted-foreground lg:block">
        Relays
      </p>
      <TargetButton
        active={target.scope === "relays"}
        icon={<Server />}
        label="All Relays"
        onClick={() => onTargetChange({ scope: "relays" })}
      />
      {relays.map((relay) => (
        <TargetButton
          key={relay.id}
          active={target.scope === "relay" && target.relayId === relay.id}
          detail={relay.hostsKiln ? "Hosts Kiln" : undefined}
          icon={
            <span
              aria-hidden
              className={cn(
                "size-2 rounded-full",
                relay.connected ? "bg-emerald-400" : "bg-muted-foreground/50"
              )}
            />
          }
          label={relay.name}
          title={relay.connected ? undefined : "Not connected"}
          onClick={() => onTargetChange({ scope: "relay", relayId: relay.id })}
        />
      ))}
    </nav>
  )
})

function TargetButton({
  active,
  detail,
  icon,
  label,
  title,
  onClick,
}: {
  active: boolean
  detail?: string
  icon: React.ReactNode
  label: string
  title?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      title={title}
      className={cn(
        "flex h-8 min-w-0 shrink-0 items-center gap-2 px-2 text-left text-sm transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring lg:w-full [&_svg]:size-4 [&_svg]:shrink-0",
        active
          ? "bg-muted text-foreground"
          : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      )}
      onClick={onClick}
    >
      <span className="grid size-4 shrink-0 place-items-center">{icon}</span>
      <span className="min-w-0 truncate">{label}</span>
      {detail ? (
        <span className="ml-auto shrink-0 text-[0.6875rem] text-muted-foreground">
          {detail}
        </span>
      ) : null}
    </button>
  )
}

function SettingsHeader({
  relays,
  search,
  target,
  onSearchChange,
}: {
  relays: ReadonlyArray<KilnSettingsRelay>
  search: string
  target: KilnSettingsTarget
  onSearchChange: (search: string) => void
}) {
  const relayName =
    target.scope === "relay"
      ? (relays.find((relay) => relay.id === target.relayId)?.name ?? "Relay")
      : null
  return (
    <header className="flex flex-col gap-3 sm:flex-row sm:items-end">
      <div className="min-w-0 flex-1">
        <h2 className="font-heading text-lg font-semibold">
          {target.scope === "hearth"
            ? "Hearth"
            : target.scope === "relays"
              ? "All Relays"
              : relayName}
        </h2>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {target.scope === "hearth"
            ? "Hearth took these from its environment once, on its first start. From then on what's saved here runs, and a setting without a value takes Kiln's default."
            : target.scope === "relays"
              ? "Given to every Relay. One Relay's own settings replace these, and each applies them when it restarts."
              : "Saved here, a setting replaces the value the Relay started with first, and applies when the Relay restarts."}
        </p>
      </div>
      <div className="relative w-full sm:w-64">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          aria-label="Search settings"
          className="h-8 pr-8 pl-8"
          placeholder="Search settings"
          type="search"
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
        />
        {search ? (
          <button
            type="button"
            aria-label="Clear search"
            className="absolute top-1/2 right-2 grid size-5 -translate-y-1/2 place-items-center text-muted-foreground hover:text-foreground"
            onClick={() => onSearchChange("")}
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>
    </header>
  )
}

function SettingsBody({
  terms,
  view,
}: {
  terms: string
  view: KilnSettingsView
}) {
  const scope: KilnSettingScope =
    view.target.scope === "hearth" ? "hearth" : "relay"
  const definitions = kilnSettingsByScope[scope]
  const states = React.useMemo(
    () => new Map(view.settings.map((setting) => [setting.name, setting])),
    [view.settings]
  )
  const groups = React.useMemo(() => {
    const words = terms.split(/\s+/u).filter(Boolean)
    return kilnSettingGroups[scope]
      .map((group) => ({
        group,
        settings: [...definitions.values()].filter(
          (setting) =>
            setting.group === group &&
            words.every((word) => searchText(setting).includes(word))
        ),
      }))
      .filter((group) => group.settings.length > 0)
  }, [definitions, scope, terms])
  const pending = view.settings.filter((setting) => setting.pendingRestart)
  const host = view.relays.find((relay) => relay.hostsKiln)

  return (
    <>
      {view.error ? <SettingsNotice>{view.error}</SettingsNotice> : null}
      {view.target.scope === "relay" && !view.reachable && !view.error ? (
        <SettingsNotice>
          This Relay didn't answer, so what it runs now isn't shown. What's
          saved here reaches it when it connects.
        </SettingsNotice>
      ) : null}
      {pending.length > 0 ? (
        <RestartNotice
          addressPending={pending.some(
            (setting) => setting.name === "KILN_URL"
          )}
          count={pending.length}
          hostRelayId={host?.id ?? null}
          target={view.target}
        />
      ) : null}
      {groups.length === 0 ? (
        <p className="py-10 text-center text-xs text-muted-foreground">
          No settings match.
        </p>
      ) : (
        groups.map(({ group, settings }) => (
          <section key={group} className="min-w-0 border bg-background/45">
            <h3 className="border-b px-4 py-2.5 text-sm font-semibold">
              {group === "Startup" ? "Set where Kiln starts" : group}
            </h3>
            <div className="divide-y">
              {settings.map((setting) => {
                const state = states.get(setting.name)
                return state ? (
                  <SettingRow
                    key={setting.name}
                    setting={setting}
                    state={state}
                    target={view.target}
                  />
                ) : null
              })}
            </div>
          </section>
        ))
      )}
    </>
  )
}

function searchText(setting: KilnSettingDefinition): string {
  return `${setting.label} ${setting.name} ${setting.description} ${setting.group}`.toLowerCase()
}

function SettingsNotice({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="status"
      className="flex items-start gap-2 border border-amber-400/25 bg-amber-400/8 px-3 py-2.5 text-xs leading-5 text-amber-200 light:text-amber-800"
    >
      <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  )
}

function RestartNotice({
  addressPending,
  count,
  hostRelayId,
  target,
}: {
  addressPending: boolean
  count: number
  hostRelayId: string | null
  target: KilnSettingsTarget
}) {
  const settings =
    count === 1 ? "1 saved setting applies" : `${count} saved settings apply`
  // A new address needs the Relay that hosts Kiln to route it, and it
  // restarts Hearth with it.
  const throughRelay =
    target.scope === "hearth" && hostRelayId !== null && addressPending
  return (
    <div className="flex flex-wrap items-center gap-3 border border-primary/25 bg-primary/8 px-3 py-2 text-xs leading-5">
      <RotateCw className="size-3.5 shrink-0 text-primary-ink" />
      <span className="min-w-0 flex-1">
        {target.scope === "hearth"
          ? throughRelay
            ? `${settings} when the Relay that hosts Kiln restarts, which routes Hearth's new address and restarts Hearth.`
            : hostRelayId
              ? `${settings} when Hearth restarts.`
              : `${settings} when Hearth's container restarts.`
          : `${settings} when this Relay restarts. Its game servers, Apps and databases keep running.`}
      </span>
      {throughRelay ? (
        <RelayRestartButton relayId={hostRelayId} />
      ) : target.scope === "hearth" && hostRelayId ? (
        <KilnRestartButton relayId={hostRelayId} target="hearth" />
      ) : target.scope === "relay" ? (
        <RelayRestartButton relayId={target.relayId} />
      ) : null}
    </div>
  )
}

function RelayRestartButton({ relayId }: { relayId: string }) {
  const queryClient = useQueryClient()
  const restart = useMutation({
    mutationFn: () => restartRelay({ data: { relayId } }),
    onError: (cause) =>
      showToast({
        type: "error",
        message: messageFrom(cause, "Couldn't restart the Relay."),
      }),
    onSuccess: () => {
      showToast({ type: "info", message: "Restarting the Relay" })
      // It answers again once it's back.
      setTimeout(
        () =>
          void queryClient.invalidateQueries({
            queryKey: queryKeys.kilnSettings.all,
          }),
        8_000
      )
    },
  })
  return (
    <Button
      disabled={restart.isPending}
      size="sm"
      type="button"
      variant="outline"
      onClick={() => restart.mutate()}
    >
      {restart.isPending ? (
        <LoaderCircle className="animate-spin" />
      ) : (
        <RotateCw />
      )}
      Restart Relay
    </Button>
  )
}

// Where the value in force comes from.
function sourceOf(
  state: KilnSettingState,
  target: KilnSettingsTarget
): { label: string; saved: boolean } {
  if (state.savedSet) {
    return {
      label:
        target.scope === "relays"
          ? "All Relays"
          : target.scope === "relay"
            ? "This Relay"
            : "Saved",
      saved: true,
    }
  }
  if (state.inheritedSet) return { label: "All Relays", saved: false }
  if (state.environmentSet) {
    return {
      label: target.scope === "hearth" ? "Environment" : "Initial",
      saved: false,
    }
  }
  return { label: "Default", saved: false }
}

const SettingRow = React.memo(function SettingRow({
  setting,
  state,
  target,
}: {
  setting: KilnSettingDefinition
  state: KilnSettingState
  target: KilnSettingsTarget
}) {
  const source = sourceOf(state, target)
  const fixed = setting.applies === "startup"
  return (
    <div className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(14rem,22rem)] md:items-start">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-medium">{setting.label}</span>
          <span
            className={cn(
              "type-technical-label px-1.5 py-px",
              source.saved
                ? "bg-primary/12 text-primary-ink"
                : "bg-muted text-muted-foreground"
            )}
          >
            {source.label}
          </span>
          {state.pendingRestart ? (
            <span className="type-technical-label bg-amber-400/12 px-1.5 py-px text-amber-200 light:text-amber-800">
              Restart to apply
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {setting.description}
        </p>
        <p className="mt-1 text-[0.6875rem] text-muted-foreground/80">
          <span className="font-mono break-all">{setting.name}</span>
          {setting.applies === "now" ? " · applies at once" : null}
        </p>
      </div>
      {fixed ? (
        <FixedValue setting={setting} state={state} />
      ) : (
        <SettingControl setting={setting} state={state} target={target} />
      )}
    </div>
  )
})

// A setting shown but not changed here, since it's set where Kiln starts.
function FixedValue({
  setting,
  state,
}: {
  setting: KilnSettingDefinition
  state: KilnSettingState
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <Lock className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate font-mono">
        {setting.input.kind === "secret"
          ? state.environmentSet
            ? "Set"
            : "Not set"
          : (state.active ?? state.environment ?? "Not set")}
      </span>
    </div>
  )
}

// The value shown for a setting: what's saved for this target, else what it
// inherits, else its environment's.
function shownValue(state: KilnSettingState): string {
  return state.saved ?? state.inherited ?? state.environment ?? ""
}

function useSaveSetting(
  setting: KilnSettingDefinition,
  target: KilnSettingsTarget
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (value: string | null) =>
      saveKilnSetting({ data: { name: setting.name, target, value } }),
    onError: (cause) =>
      showToast({
        type: "error",
        message: messageFrom(cause, `Couldn't save ${setting.label}.`),
      }),
    onSuccess: (result, value) =>
      showToast(savedToast(setting, target, result, value === null)),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.kilnSettings.all }),
  })
}

function savedToast(
  setting: KilnSettingDefinition,
  target: KilnSettingsTarget,
  result: KilnSettingWriteResult,
  reset: boolean
): { type: "success" | "info" | "warning"; message: string } {
  const done = reset ? `${setting.label} reset.` : `${setting.label} saved.`
  const when =
    target.scope === "hearth"
      ? result.applies === "now"
        ? "Hearth uses it now."
        : "It applies when Hearth restarts."
      : target.scope === "relays"
        ? "Each Relay applies it when it restarts."
        : "It applies when the Relay restarts."
  const parts = [done, when]
  if (result.unreachable > 0) {
    parts.push(
      result.unreachable === 1
        ? "A Relay that isn't connected gets it when it connects."
        : `${result.unreachable} Relays that aren't connected get it when they connect.`
    )
  }
  if (result.refused.length > 0) {
    parts.push(
      `Refused by ${result.refused.map((refusal) => `${refusal.relay} (${refusal.message})`).join(", ")}.`
    )
    return { type: "warning", message: parts.join(" ") }
  }
  return {
    type:
      result.applies === "now" && target.scope === "hearth"
        ? "success"
        : "info",
    message: parts.join(" "),
  }
}

function SettingControl({
  setting,
  state,
  target,
}: {
  setting: KilnSettingDefinition
  state: KilnSettingState
  target: KilnSettingsTarget
}) {
  const save = useSaveSetting(setting, target)
  const reset = state.savedSet ? (
    <Button
      aria-label={`Reset ${setting.label}`}
      disabled={save.isPending}
      size="icon-sm"
      title={
        target.scope === "relay" && state.inheritedSet
          ? "Reset to All Relays'"
          : target.scope === "hearth"
            ? "Reset to Kiln's default"
            : "Reset to the Relay's initial value or default"
      }
      type="button"
      variant="ghost"
      onClick={() => save.mutate(null)}
    >
      <RotateCcw />
    </Button>
  ) : null
  const input = setting.input

  if (input.kind === "flag") {
    const value = shownValue(state)
    const checked = value
      ? /^(?:1|true|yes|on)$/iu.test(value)
      : setting.fallback === "On"
    return (
      <div className="flex items-center justify-end gap-2 md:justify-start">
        <Switch
          aria-label={setting.label}
          checked={checked}
          disabled={save.isPending}
          onCheckedChange={(next) => save.mutate(next ? "true" : "false")}
        />
        <span className="text-xs text-muted-foreground">
          {checked ? "On" : "Off"}
        </span>
        {save.isPending ? (
          <LoaderCircle className="size-3.5 animate-spin text-muted-foreground" />
        ) : null}
        <span className="ml-auto">{reset}</span>
      </div>
    )
  }

  if (input.kind === "choice") {
    const value = shownValue(state)
    return (
      <div className="flex items-center gap-1.5">
        <Select
          disabled={save.isPending}
          value={value || undefined}
          onValueChange={(next) => save.mutate(next)}
        >
          <SelectTrigger aria-label={setting.label} className="w-full min-w-0">
            <SelectValue placeholder={placeholderFor(setting, target)} />
          </SelectTrigger>
          <SelectContent>
            {input.options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {reset}
      </div>
    )
  }

  return (
    <TextControl
      // Per target and shown value, so a draft never carries to another
      // Relay and one left untouched follows what it shows.
      key={`${targetKey(target)}\u0000${shownValue(state)}\u0000${state.savedSet}`}
      pending={save.isPending}
      reset={reset}
      setting={setting}
      state={state}
      target={target}
      onSave={(value) => save.mutate(value)}
    />
  )
}

function targetKey(target: KilnSettingsTarget): string {
  return target.scope === "relay" ? `relay:${target.relayId}` : target.scope
}

function placeholderFor(
  setting: KilnSettingDefinition,
  target: KilnSettingsTarget
): string {
  if (target.scope === "relays") {
    return setting.fallback
      ? `Each Relay's own · ${setting.fallback}`
      : "Each Relay's own"
  }
  return setting.fallback
}

// A typed value, saved with Enter or Save, put back with Escape.
function TextControl({
  pending,
  reset,
  setting,
  state,
  target,
  onSave,
}: {
  pending: boolean
  reset: React.ReactNode
  setting: KilnSettingDefinition
  state: KilnSettingState
  target: KilnSettingsTarget
  onSave: (value: string) => void
}) {
  const secret = setting.input.kind === "secret"
  const initial = secret ? "" : shownValue(state)
  const [draft, setDraft] = React.useState(initial)
  const dirty = draft !== initial && draft.trim() !== ""
  const placeholder = secret
    ? state.savedSet
      ? "Saved · type to replace"
      : state.inheritedSet
        ? "From All Relays · type to replace"
        : state.environmentSet
          ? target.scope === "hearth"
            ? "Set in the environment · type to replace"
            : "Set when the Relay first started · type to replace"
          : setting.fallback
    : placeholderFor(setting, target)
  const unit = setting.input.kind === "integer" ? setting.input.unit : undefined
  return (
    <form
      className="flex items-center gap-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        if (dirty) onSave(draft)
      }}
    >
      <div className="relative min-w-0 flex-1">
        <Input
          aria-label={setting.label}
          autoComplete="off"
          className={cn("h-8 font-mono text-xs", unit && "pr-16")}
          disabled={pending}
          inputMode={setting.input.kind === "integer" ? "numeric" : undefined}
          placeholder={placeholder}
          spellCheck={false}
          type={secret ? "password" : "text"}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setDraft(initial)
          }}
        />
        {unit ? (
          <span className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[0.6875rem] text-muted-foreground">
            {unit}
          </span>
        ) : null}
      </div>
      {dirty ? (
        <Button disabled={pending} size="sm" type="submit">
          {pending ? <LoaderCircle className="animate-spin" /> : null}
          Save
        </Button>
      ) : null}
      {reset}
    </form>
  )
}
