import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query"
import { RadioTower, Timer } from "lucide-react"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"

import { InfoHint } from "@/components/info-page"
import { uptimeIntervalLabels } from "@/components/monitoring/uptime-presentation"
import { SettingsPanel, SettingsRow } from "@/components/settings-panel"
import { queryKeys, uptimePreferencesQueryOptions } from "@/lib/query-options"
import {
  mostUptimeRelays,
  uptimeIntervals,
  type UptimePreferences,
} from "@/lib/uptime"
import { saveUptimePreferences } from "@/server/uptime"

const upTo = (most: number) =>
  Array.from({ length: most }, (_, index) => index + 1)

const relayCounts = upTo(mostUptimeRelays).map((count) => ({
  label: count === 1 ? "1 Relay" : `${count} Relays`,
  value: count,
}))
const intervals = uptimeIntervals.map((seconds) => ({
  label: uptimeIntervalLabels[seconds],
  value: seconds,
}))
const failureCounts = upTo(10).map((count) => ({
  label: count === 1 ? "1 failed check" : `${count} failed checks`,
  value: count,
}))

/** How someone wants the Apps they own checked, saved as they change it. */
export function MonitoringSettingsPage() {
  const queryClient = useQueryClient()
  const { data: preferences } = useSuspenseQuery(
    uptimePreferencesQueryOptions()
  )
  const { mutate } = useMutation({
    mutationFn: (data: UptimePreferences) => saveUptimePreferences({ data }),
    // One after another, so the last change is the one that stands.
    scope: { id: "uptime-preferences" },
    onError: (error) => {
      showToast({ message: error.message, type: "error" })
    },
    // Loads what was saved, and what each App goes by now.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.uptime.all }),
  })
  const update = (change: Partial<UptimePreferences>) => {
    const { queryKey } = uptimePreferencesQueryOptions()
    const next = {
      ...(queryClient.getQueryData(queryKey) ?? preferences),
      ...change,
    }
    queryClient.setQueryData(queryKey, next)
    mutate(next)
  }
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
                How many Relays besides an App's own open its address. Yours are
                used first, and other people's never are.
              </p>
              <p>
                An App is down when more than half of them can't reach it, so
                with three, one Relay's own trouble doesn't count.
              </p>
            </InfoHint>
          }
        >
          <Choice
            label="Other Relays per App"
            options={relayCounts}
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
                These apply to every App you own that doesn't have its own. Set
                an App's own from its row on the Uptime page.
              </p>
            </InfoHint>
          }
        >
          <Choice
            label="Check every"
            options={intervals}
            value={preferences.intervalSeconds}
            onChange={(intervalSeconds) => update({ intervalSeconds })}
          />
        </SettingsRow>
        <SettingsRow label="Down after">
          <Choice
            label="Down after"
            options={failureCounts}
            value={preferences.failures}
            onChange={(failures) => update({ failures })}
          />
        </SettingsRow>
      </SettingsPanel>
    </div>
  )
}

function Choice<Value extends number>({
  label,
  onChange,
  options,
  value,
}: {
  label: string
  onChange: (value: Value) => void
  options: ReadonlyArray<{ readonly label: string; readonly value: Value }>
  value: Value
}) {
  return (
    <Select
      value={String(value)}
      onValueChange={(chosen) => {
        const option = options.find((each) => String(each.value) === chosen)
        if (option) onChange(option.value)
      }}
    >
      <SelectTrigger aria-label={label} className="w-40">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={String(option.value)}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
