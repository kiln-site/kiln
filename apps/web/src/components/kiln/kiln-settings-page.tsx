import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Fingerprint,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  SearchX,
  Settings2,
  TriangleAlert,
} from "lucide-react"

import { kilnSettings, type KilnSetting } from "@workspace/contracts"
import { Badge } from "@workspace/ui/components/badge"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

import { HearthMark } from "@/components/hearth-mark"
import { CopyMetaRow } from "@/components/info-card"
import { RelayKindIcon } from "@/components/instance-kind-icon"
import { messageFrom } from "@/components/relay/relay-actions"
import {
  SettingsEmptyState,
  SettingsPage,
  SettingsPanel,
} from "@/components/settings-panel"
import { settlePromises } from "@/effect/promise"
import {
  kilnSettingsQueryOptions,
  kilnSettingsRelaysQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import {
  saveKilnSetting,
  syncKilnSetting,
  type KilnSettingsRelay,
  type KilnSettingsSent,
} from "@/server/kiln-settings"

// Kiln's settings are the environment variables worth changing while Kiln
// runs, saved for the whole installation. A row is one variable, named as
// it's set on a container, and saving one is setting it there, on Hearth and
// on every Relay that reads it. See docs/kiln-settings.md.

/** A Relay whose value for a setting isn't the installation's. */
interface Differing {
  readonly relay: string
  /** Null when it has none, or it's a secret. */
  readonly value: string | null
}

/** What the Relays have, by setting. */
interface AcrossRelays {
  readonly differing: ReadonlyMap<string, ReadonlyArray<Differing>>
  /** The settings the Relay that runs this Kiln keeps in Hearth's place. */
  readonly host: ReadonlyMap<
    string,
    { pending: boolean; saved: boolean; value: string | null }
  >
  /** Settings some Relay hasn't restarted for. */
  readonly pending: ReadonlySet<string>
  /** Relays with a saved setting they haven't restarted for. */
  readonly restart: ReadonlyArray<{ name: string; relayId: string }>
  /** Relays that couldn't be asked, with why. */
  readonly unasked: ReadonlyArray<string>
}

const hostKept = new Set(
  kilnSettings.filter((setting) => setting.host).map((setting) => setting.name)
)

export const KilnSettingsPage = React.memo(function KilnSettingsPage() {
  const queryClient = useQueryClient()
  const { data: installation } = useQuery(kilnSettingsQueryOptions())
  const { data: relays } = useQuery(kilnSettingsRelaysQueryOptions())
  const [search, setSearch] = React.useState("")
  // The rows filter behind the typing, which stays immediate.
  const deferredSearch = React.useDeferredValue(search)
  const across = React.useMemo(() => acrossRelays(relays ?? []), [relays])
  const values = React.useMemo(
    () => new Map(installation?.values.map((value) => [value.name, value])),
    [installation]
  )
  const groups = React.useMemo(
    () => groupsMatching(deferredSearch),
    [deferredSearch]
  )

  const sent = React.useCallback(
    async (send: () => Promise<KilnSettingsSent>, done: string) => {
      const [settled] = await settlePromises([send], (run) => run())
      await queryClient.invalidateQueries({
        queryKey: queryKeys.kilnSettings.all,
      })
      if (settled?.status !== "fulfilled") {
        showToast({
          type: "error",
          message: messageFrom(settled?.reason, "Couldn't save it"),
        })
        return false
      }
      const { failed } = settled.value
      showToast(
        failed.length > 0
          ? { type: "info", message: `${done}, except on ${failed.join("; ")}` }
          : { type: "success", message: done }
      )
      return true
    },
    [queryClient]
  )
  const save = React.useCallback(
    (name: string, value: string | null) =>
      sent(
        () => saveKilnSetting({ data: { name, value } }),
        value === null ? `${name} reset` : `${name} saved`
      ),
    [sent]
  )
  const sync = React.useCallback(
    (name: string) =>
      sent(() => syncKilnSetting({ data: { name } }), `${name} synced`),
    [sent]
  )

  const hearthPending = installation?.values.some((value) => value.pending)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SettingsPage>
        {installation?.installationId ? (
          <section className="overflow-hidden rounded-xl border bg-card/45">
            <CopyMetaRow
              icon={Fingerprint}
              label="Installation ID"
              value={installation.installationId}
            />
          </section>
        ) : null}
        <Input
          aria-label="Search settings"
          className="w-72 max-w-full"
          placeholder="Search settings"
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {across.unasked.length > 0 ? (
          <p className="rounded-lg border bg-card/45 px-3 py-2 text-xs leading-5 text-muted-foreground">
            Couldn't ask {across.unasked.join("; ")}
          </p>
        ) : null}
        {hearthPending || across.restart.length > 0 ? (
          <PendingNotice
            hearth={hearthPending === true}
            relays={across.restart}
          />
        ) : null}
        {groups.length === 0 ? (
          <div className="grid min-h-40 rounded-xl border border-dashed bg-card/25">
            <SettingsEmptyState icon={<SearchX />}>
              No setting matches “{deferredSearch}”.
            </SettingsEmptyState>
          </div>
        ) : (
          groups.map(([group, settings]) => (
            <SettingsPanel key={group} icon={<Settings2 />} title={group}>
              {settings.map((setting) => {
                const value = values.get(setting.name)
                const host = across.host.get(setting.name)
                return (
                  <SettingRow
                    key={setting.name}
                    current={host?.value ?? value?.value ?? null}
                    differing={across.differing.get(setting.name)}
                    pending={
                      value?.pending === true ||
                      host?.pending === true ||
                      across.pending.has(setting.name)
                    }
                    saved={host?.saved ?? value?.saved === true}
                    set={host?.value != null || value?.set === true}
                    setting={setting}
                    onSave={save}
                    onSync={sync}
                  />
                )
              })}
            </SettingsPanel>
          ))
        )}
      </SettingsPage>
    </div>
  )
})

// Says what a saved setting is waiting for, and where to restart it.
function PendingNotice({
  hearth,
  relays,
}: {
  hearth: boolean
  relays: ReadonlyArray<{ name: string; relayId: string }>
}) {
  const link = "font-medium text-foreground underline"
  const count = relays.length + (hearth ? 1 : 0)
  return (
    <p className="rounded-lg border bg-card/45 px-3 py-2 text-xs leading-5 text-muted-foreground">
      Saved settings marked “Restart to apply” take effect when{" "}
      {hearth ? (
        <Link className={link} to="/kiln/info">
          Hearth
        </Link>
      ) : null}
      {relays.map((relay, index) => (
        <React.Fragment key={relay.relayId}>
          {hearth || index > 0 ? ", " : null}
          <Link
            className={link}
            params={{ relayId: relay.relayId }}
            to="/relay/$relayId"
          >
            {relay.name}
          </Link>
        </React.Fragment>
      ))}{" "}
      {count === 1 ? "restarts" : "restart"}.
    </p>
  )
}

const SettingRow = React.memo(function SettingRow({
  current,
  differing,
  onSave,
  onSync,
  pending,
  saved,
  set,
  setting,
}: {
  /** The installation's value; null when unset, and always for a secret. */
  current: string | null
  differing: ReadonlyArray<Differing> | undefined
  onSave: (name: string, value: string | null) => Promise<boolean>
  onSync: (name: string) => Promise<boolean>
  pending: boolean
  saved: boolean
  set: boolean
  setting: KilnSetting
}) {
  // What's typed and not yet saved; null shows the installation's value.
  const [draft, setDraft] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const dirty = draft !== null && draft !== (current ?? "")

  const save = async (value: string | null) => {
    setBusy(true)
    const done = await onSave(setting.name, value)
    setBusy(false)
    if (done) setDraft(null)
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b px-4 py-3 last:border-b-0">
      <div className="min-w-0 flex-1 basis-80">
        <div className="flex flex-wrap items-center gap-2">
          <ReadBy setting={setting} />
          <code className="font-mono text-[13px] font-medium break-all">
            {setting.name}
          </code>
          {saved ? <Badge variant="outline">Saved</Badge> : null}
          {pending ? <Badge variant="secondary">Restart to apply</Badge> : null}
          {differing ? (
            <DifferingNotice
              differing={differing}
              secret={setting.kind === "secret"}
              onSync={() => onSync(setting.name)}
            />
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {setting.description}
        </p>
      </div>
      <div className="flex max-w-full min-w-0 items-center gap-2">
        {dirty ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            onClick={() => void save(draft)}
          >
            Save
          </Button>
        ) : saved ? (
          <Button
            aria-label={`Reset ${setting.name}`}
            disabled={busy}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => void save(null)}
          >
            <RotateCcw /> Reset
          </Button>
        ) : null}
        {setting.kind === "flag" ? (
          <Switch
            aria-label={setting.name}
            checked={(current ?? setting.fallback) === "true"}
            disabled={busy}
            onCheckedChange={(checked) => void save(String(checked))}
          />
        ) : (
          <Input
            aria-label={setting.name}
            autoComplete="off"
            className="w-72 max-w-full font-mono text-xs"
            disabled={busy}
            inputMode={setting.kind === "number" ? "decimal" : undefined}
            placeholder={
              setting.kind === "secret" && set
                ? "Set. Type to replace it"
                : setting.fallback
                  ? `Default: ${setting.fallback}`
                  : "Not set"
            }
            spellCheck={false}
            type={setting.kind === "secret" ? "password" : "text"}
            value={draft ?? current ?? ""}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && dirty) void save(draft)
              if (event.key === "Escape") setDraft(null)
            }}
          />
        )}
      </div>
    </div>
  )
})

// Which of Hearth and the Relays read a setting.
const ReadBy = React.memo(function ReadBy({
  setting,
}: {
  setting: KilnSetting
}) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {setting.hearth ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span aria-label="Hearth reads it" role="img">
              <HearthMark className="size-3.5" />
            </span>
          </TooltipTrigger>
          <TooltipContent>Hearth reads it</TooltipContent>
        </Tooltip>
      ) : null}
      {setting.relay ? (
        <Tooltip>
          <TooltipTrigger asChild>
            <span aria-label="Every Relay reads it" role="img">
              <RelayKindIcon className="size-3.5" />
            </span>
          </TooltipTrigger>
          <TooltipContent>Every Relay reads it</TooltipContent>
        </Tooltip>
      ) : null}
    </span>
  )
})

// The Relays that have something else for a setting, and the way to give
// them the installation's.
function DifferingNotice({
  differing,
  onSync,
  secret,
}: {
  differing: ReadonlyArray<Differing>
  onSync: () => Promise<boolean>
  secret: boolean
}) {
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const label =
    differing.length === 1
      ? `${differing[0]!.relay} differs`
      : `${differing.length} Relays differ`
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          aria-label={label}
          className="size-6 text-amber-600 dark:text-amber-400"
          size="icon"
          type="button"
          variant="ghost"
        >
          <TriangleAlert className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <p className="border-b px-3 py-2 text-xs font-medium">{label}</p>
        <ul className="max-h-56 overflow-y-auto px-3 py-2 text-xs">
          {differing.map((entry) => (
            <li
              key={entry.relay}
              className="flex items-baseline justify-between gap-3 py-1"
            >
              <span className="min-w-0 truncate">{entry.relay}</span>
              <span className="min-w-0 truncate font-mono text-muted-foreground">
                {secret ? "another value" : (entry.value ?? "not set")}
              </span>
            </li>
          ))}
        </ul>
        <div className="border-t px-3 py-2">
          <Button
            className="w-full"
            disabled={busy}
            size="sm"
            type="button"
            onClick={async () => {
              setBusy(true)
              const done = await onSync()
              setBusy(false)
              if (done) setOpen(false)
            }}
          >
            {busy ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
            Sync with the installation
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

function acrossRelays(relays: ReadonlyArray<KilnSettingsRelay>): AcrossRelays {
  const differing = new Map<string, Array<Differing>>()
  const host: Map<
    string,
    { pending: boolean; saved: boolean; value: string | null }
  > = new Map()
  const pending = new Set<string>()
  const restart: Array<{ name: string; relayId: string }> = []
  const unasked: Array<string> = []
  for (const relay of relays) {
    if (relay.error) unasked.push(`${relay.name}: ${relay.error}`)
    for (const setting of relay.settings) {
      if (relay.host && hostKept.has(setting.name)) {
        host.set(setting.name, setting)
      } else {
        if (setting.pending) pending.add(setting.name)
        if (setting.differs) {
          const entry = { relay: relay.name, value: setting.value }
          const entries = differing.get(setting.name)
          if (entries) entries.push(entry)
          else differing.set(setting.name, [entry])
        }
      }
    }
    if (relay.settings.some((setting) => setting.pending)) {
      restart.push({ name: relay.name, relayId: relay.relayId })
    }
  }
  return { differing, host, pending, restart, unasked }
}

// The groups in the catalog's order, keeping the settings that match the
// search by variable, description or group.
function groupsMatching(search: string): Array<[string, Array<KilnSetting>]> {
  const words = search.toLowerCase().split(/\s+/u).filter(Boolean)
  const groups = new Map<string, Array<KilnSetting>>()
  for (const setting of kilnSettings) {
    const text =
      `${setting.name} ${setting.name.replaceAll("_", " ")} ${setting.description} ${setting.group}`.toLowerCase()
    if (!words.every((word) => text.includes(word))) continue
    const group = groups.get(setting.group)
    if (group) group.push(setting)
    else groups.set(setting.group, [setting])
  }
  return [...groups]
}
