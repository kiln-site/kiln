import * as React from "react"
import {
  useMutation,
  useMutationState,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { RadioTower, Timer } from "lucide-react"

import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"

import { InfoHint } from "@/components/info-page"
import { SettingsPanel, SettingsRow } from "@/components/settings-panel"
import { queryKeys, uptimePreferencesQueryOptions } from "@/lib/query-options"
import { uptimeLimits, type UptimePreferences } from "@/lib/uptime"
import { saveUptimePreferences } from "@/server/uptime"

const saveKey = ["uptime", "save-preferences"] as const

/** How someone wants the Apps they own checked, saved as they change it. */
export function MonitoringSettingsPage() {
  const queryClient = useQueryClient()
  const { data: saved } = useSuspenseQuery(uptimePreferencesQueryOptions())
  // Shown over what's saved until that includes them, however often it's
  // loaded meanwhile.
  const pending = useMutationState({
    filters: { mutationKey: saveKey, status: "pending" },
    select: ({ state }) => state.variables as Partial<UptimePreferences>,
  })
  const preferences: UptimePreferences = Object.assign({}, saved, ...pending)
  const { mutate: update } = useMutation({
    mutationKey: saveKey,
    // Only what changed, so one save never undoes another.
    mutationFn: (data: Partial<UptimePreferences>) =>
      saveUptimePreferences({ data }),
    scope: { id: "uptime-preferences" },
    onError: (error) => {
      showToast({ message: error.message, type: "error" })
    },
    // Loads what was saved, and what each App goes by now.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.uptime.all }),
  })
  return (
    <div className="grid max-w-5xl gap-4 lg:grid-cols-2 lg:items-start">
      <SettingsPanel
        icon={<RadioTower />}
        title="Where your Apps are checked from"
      >
        <SettingsRow
          label="Other Relays per App"
          hint={
            <InfoHint
              openOnHover
              align="start"
              label="About how many Relays check an App"
              title="Other Relays per App"
            >
              <p>
                How many Relays besides an App's own open its address, up to
                five. Yours are used first, and other people's never are.
              </p>
              <p>
                An App is down when more than half of them can't reach it, so
                with three, one Relay's own trouble doesn't count.
              </p>
            </InfoHint>
          }
        >
          <NumberSetting
            label="Other Relays per App"
            limits={uptimeLimits.relays}
            value={preferences.relays}
            onChange={(relays) => update({ relays })}
          />
        </SettingsRow>
        <SettingsRow
          label="Let Kiln's Relays fill in"
          hint={
            <InfoHint
              openOnHover
              align="start"
              label="About Kiln's Relays"
              title="Kiln's Relays"
            >
              <p>
                When you have too few other Relays, ones run by this Kiln's
                administrators check your Apps for the rest. They only open your
                Apps' public addresses.
              </p>
              <p>
                When this is off, only your own Relays check them. With just
                one, it checks its own Apps, which can't show whether the rest
                of the world reaches it.
              </p>
            </InfoHint>
          }
        >
          <Switch
            aria-label="Let Kiln's Relays fill in"
            checked={preferences.kilnRelays}
            onCheckedChange={(kilnRelays) => update({ kilnRelays })}
          />
        </SettingsRow>
      </SettingsPanel>
      <SettingsPanel icon={<Timer />} title="How your Apps are checked">
        <SettingsRow
          label="Check every"
          hint={
            <InfoHint
              openOnHover
              align="start"
              label="About these defaults"
              title="Defaults for your Apps"
            >
              <p>
                From every 30 seconds to once an hour. This and how many failed
                checks mean down apply to every App you own that doesn't have
                its own. Set an App's own from its row on the Uptime page.
              </p>
            </InfoHint>
          }
        >
          <NumberSetting
            label="Check every"
            limits={uptimeLimits.intervalSeconds}
            unit="seconds"
            value={preferences.intervalSeconds}
            onChange={(intervalSeconds) => update({ intervalSeconds })}
          />
        </SettingsRow>
        <SettingsRow label="Down after">
          <NumberSetting
            label="Down after"
            limits={uptimeLimits.failures}
            unit="failed checks"
            value={preferences.failures}
            onChange={(failures) => update({ failures })}
          />
        </SettingsRow>
      </SettingsPanel>
    </div>
  )
}

/** Saved once it's typed, not at each key: on leaving it, or on Enter. */
function NumberSetting({
  label,
  limits: { max, min },
  onChange,
  unit,
  value,
}: {
  label: string
  limits: { readonly max: number; readonly min: number }
  onChange: (value: number) => void
  /** Left out when the label says it. */
  unit?: string
  value: number
}) {
  const unitId = React.useId()
  const [draft, setDraft] = React.useState<string | null>(null)
  const commit = () => {
    if (draft === null) return
    setDraft(null)
    if (!draft.trim() || !Number.isFinite(Number(draft))) return
    const next = Math.min(max, Math.max(min, Math.round(Number(draft))))
    if (next !== value) onChange(next)
  }
  return (
    <>
      <Input
        type="number"
        aria-label={label}
        aria-describedby={unit && unitId}
        className="w-20 font-mono"
        max={max}
        min={min}
        step={1}
        value={draft ?? String(value)}
        onBlur={commit}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit()
          if (event.key === "Escape") setDraft(null)
        }}
      />
      {unit ? (
        <span id={unitId} className="w-24 text-xs text-muted-foreground">
          {unit}
        </span>
      ) : null}
    </>
  )
}
