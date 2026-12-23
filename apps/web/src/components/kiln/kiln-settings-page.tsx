import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import {
  Fingerprint,
  LoaderCircle,
  RefreshCw,
  SearchX,
  Settings2,
  TriangleAlert,
} from "lucide-react"

import {
  kilnSettings,
  privateNetworkPool,
  PRIVATE_NETWORK_RANGE,
  type KilnSetting,
} from "@workspace/contracts/kiln-settings"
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

import { HeartbeatStatus } from "@/components/kiln/heartbeat-status"
import {
  KilnWatchSection,
  kilnWatchSearchText,
} from "@/components/kiln/kiln-watch-section"
import {
  LogDrainSection,
  logDrainSearchText,
} from "@/components/kiln/log-drain-section"
import { usePersonalViewOutsideKiln } from "@/components/use-personal-view"
import { HearthMark } from "@/components/hearth-mark"
import { CopyMetaRow } from "@/components/info-card"
import { RelayKindIcon } from "@/components/instance-kind-icon"
import {
  SettingsEmptyState,
  SettingsPage,
  SettingsPanel,
} from "@/components/settings-panel"
import { settlePromises } from "@/effect/promise"
import { messageFrom } from "@/lib/error-message"
import {
  kilnInstallationIdQueryOptions,
  kilnSettingsQueryOptions,
  queryKeys,
} from "@/lib/query-options"
import {
  saveKilnSetting,
  syncKilnSetting,
  type KilnSettingsSent,
  type KilnSettingState,
} from "@/server/kiln-settings"

// Kiln's settings, kept for the whole installation in Hearth's database. A
// row is one setting, named as the environment variable that gives it its
// first value. Hearth says when a row changes, so one someone else saves
// shows here at once. See docs/kiln-settings.md.

export const KilnSettingsPage = React.memo(function KilnSettingsPage() {
  const queryClient = useQueryClient()
  const { data: installationId } = useQuery(kilnInstallationIdQueryOptions())
  const { data: rows } = useQuery(kilnSettingsQueryOptions())
  const [search, setSearch] = React.useState("")
  // The rows filter behind the typing, which stays immediate.
  const deferredSearch = React.useDeferredValue(search)
  const byName = React.useMemo(
    () => new Map(rows?.map((row) => [row.name, row])),
    [rows]
  )
  // The Relays some setting waits on, each once.
  const restarting = React.useMemo(
    () => [
      ...new Map(
        rows?.flatMap((row) =>
          row.restarting.map((relay) => [relay.relayId, relay] as const)
        )
      ).values(),
    ],
    [rows]
  )
  const groups = React.useMemo(
    () => groupsMatching(deferredSearch),
    [deferredSearch]
  )
  const words = wordsOf(deferredSearch)

  const sent = React.useCallback(
    async (send: () => Promise<KilnSettingsSent>, done: string) => {
      const [settled] = await settlePromises([send], (run) => run())
      await queryClient.invalidateQueries({
        queryKey: queryKeys.kilnSettings.all,
      })
      // Whether Kiln can send email is read with who is signed in.
      void queryClient.invalidateQueries({ queryKey: queryKeys.auth.state })
      if (settled?.status !== "fulfilled") {
        showToast({
          type: "error",
          message: messageFrom(settled?.reason, "Couldn't save it"),
        })
        return false
      }
      const { refused } = settled.value
      showToast(
        refused.length > 0
          ? {
              type: "info",
              message: `${done}, but not taken by ${refused.join("; ")}`,
            }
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
        value ? `${name} saved` : `${name} cleared`
      ),
    [sent]
  )
  const sync = React.useCallback(
    (name: string) =>
      sent(() => syncKilnSetting({ data: { name } }), `${name} synced`),
    [sent]
  )

  const hearthPending = rows?.some((row) => row.restart)
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <SettingsPage>
        {installationId ? (
          <section className="overflow-hidden rounded-xl border bg-card/45">
            <CopyMetaRow
              icon={Fingerprint}
              label="Installation ID"
              value={installationId}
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
        {hearthPending || restarting.length > 0 ? (
          <PendingNotice hearth={hearthPending === true} relays={restarting} />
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
              {group === LOGS && matches(logDrainSearchText, words) ? (
                <LogDrainSection />
              ) : null}
              {group === OUTAGES && matches(kilnWatchSearchText, words) ? (
                <KilnWatchSection />
              ) : null}
              {settings.map((setting) => (
                <React.Fragment key={setting.name}>
                  <SettingRow
                    row={byName.get(setting.name)}
                    setting={setting}
                    onSave={save}
                    onSync={sync}
                  />
                  {setting.name === "KILN_HEARTBEAT_URL" ? (
                    <HeartbeatStatus
                      set={byName.get(setting.name)?.set === true}
                    />
                  ) : null}
                </React.Fragment>
              ))}
            </SettingsPanel>
          ))
        )}
      </SettingsPage>
    </div>
  )
})

// Says what a changed setting is waiting for, and where to restart it.
function PendingNotice({
  hearth,
  relays,
}: {
  hearth: boolean
  relays: KilnSettingState["restarting"]
}) {
  const personal = usePersonalViewOutsideKiln()
  const link = "font-medium text-foreground underline"
  const waiting = [
    ...(hearth
      ? [
          <Link key="hearth" className={link} to="/kiln/system">
            Hearth
          </Link>,
        ]
      : []),
    ...relays.map((relay) =>
      personal ? (
        <span key={relay.relayId}>{relay.relay}</span>
      ) : (
        <Link
          key={relay.relayId}
          className={link}
          params={{ relayId: relay.relayId }}
          to="/relay/$relayId"
        >
          {relay.relay}
        </Link>
      )
    ),
  ]
  return (
    <p className="rounded-lg border bg-card/45 px-3 py-2 text-xs leading-5 text-muted-foreground">
      Settings marked “Restart to apply” take effect when{" "}
      {waiting.map((name, index) => (
        <React.Fragment key={name.key}>
          {index === 0 ? null : index === waiting.length - 1 ? " and " : ", "}
          {name}
        </React.Fragment>
      ))}{" "}
      {waiting.length === 1 ? "restarts" : "restart"}.
      {personal && relays.length
        ? " Turn off Personal view to open Relay settings."
        : null}
    </p>
  )
}

const SettingRow = React.memo(function SettingRow({
  onSave,
  onSync,
  row,
  setting,
}: {
  onSave: (name: string, value: string | null) => Promise<boolean>
  onSync: (name: string) => Promise<boolean>
  /** The setting's row; none until the collection has loaded. */
  row: KilnSettingState | undefined
  setting: KilnSetting
}) {
  const current = row?.value ?? null
  const set = row?.set === true
  const fallback = row?.fallback ?? null
  const pending = row?.restart === true || (row?.restarting.length ?? 0) > 0
  const differs = row?.differs ?? []
  // What's typed and not yet saved; null shows the installation's value.
  const [draft, setDraft] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const dirty = draft !== null && draft !== (current ?? "")
  const range = (draft ?? current)?.trim() || setting.fallback
  const pool =
    setting.name === "KILN_RELAY_NETWORK_POOL" && range
      ? privateNetworkPool(range === "auto" ? PRIVATE_NETWORK_RANGE : range)
      : null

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
          {pending ? <Badge variant="secondary">Restart to apply</Badge> : null}
          {differs.length > 0 ? (
            <DifferingNotice
              differing={differs}
              installation={current ?? fallback}
              secret={setting.kind === "secret"}
              onSync={() => onSync(setting.name)}
            />
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {setting.description}
        </p>
        {pool && (
          <p className="mt-1 text-xs text-muted-foreground" aria-live="polite">
            Up to {pool.size.toLocaleString()} private /24 networks per Relay,
            before existing networks and routes, when Kiln assigns subnets.
          </p>
        )}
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
        ) : setting.kind === "secret" && set ? (
          // Nothing shows of a secret, so there's nothing to clear by hand.
          <Button
            aria-label={`Clear ${setting.name}`}
            disabled={busy}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => void save(null)}
          >
            Clear
          </Button>
        ) : null}
        {setting.kind === "flag" ? (
          <Switch
            aria-label={setting.name}
            checked={(current ?? fallback) === "true"}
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
                : fallback
                  ? `Default: ${fallback}`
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

// The Relays whose own containers set a setting otherwise, and the way to
// give them the installation's.
function DifferingNotice({
  differing,
  installation,
  onSync,
  secret,
}: {
  differing: KilnSettingState["differs"]
  /** What the installation has, which a Relay that syncs takes. */
  installation: string | null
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
        <p className="px-3 pt-2 text-xs leading-5 text-muted-foreground">
          {differing.length === 1 ? "Its" : "Their"} own environment sets it,
          which {differing.length === 1 ? "it keeps" : "they keep"} until synced
          {secret
            ? "."
            : `. The installation has ${installation ?? "it unset"}.`}
        </p>
        <ul className="max-h-56 overflow-y-auto px-3 py-2 text-xs">
          {differing.map((entry) => (
            <li
              key={entry.relayId}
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

const LOGS = "Logs"
const OUTAGES = "Outages"

// What a group holds beside its settings, which may match alone.
const sectionSearchText: Partial<Record<string, string>> = {
  [LOGS]: logDrainSearchText,
  [OUTAGES]: kilnWatchSearchText,
}

const wordsOf = (search: string) =>
  search.toLowerCase().split(/\s+/u).filter(Boolean)

const matches = (text: string, words: ReadonlyArray<string>) =>
  words.every((word) => text.includes(word))

// The groups in the catalog's order, keeping the settings that match the
// search by variable, description or group.
function groupsMatching(search: string): Array<[string, Array<KilnSetting>]> {
  const words = wordsOf(search)
  const groups = new Map<string, Array<KilnSetting>>()
  for (const setting of kilnSettings) {
    const section = sectionSearchText[setting.group]
    if (section && matches(section, words)) {
      groups.set(setting.group, groups.get(setting.group) ?? [])
    }
    const text =
      `${setting.name} ${setting.name.replaceAll("_", " ")} ${setting.description} ${setting.group}`.toLowerCase()
    if (!matches(text, words)) continue
    const group = groups.get(setting.group)
    if (group) group.push(setting)
    else groups.set(setting.group, [setting])
  }
  return [...groups]
}
