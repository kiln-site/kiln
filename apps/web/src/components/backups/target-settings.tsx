import { updateTagRetention } from "@/server/backup-tag-retention"
import type { TagPolicy } from "@/lib/backup-limits"
import { refreshHearthRealtimeTopics } from "@/lib/hearth-realtime"
import { tagRetentionText } from "@/lib/tag-effects"
import * as React from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { FolderX, History, LoaderCircle, ShieldCheck } from "lucide-react"
import type { BackupTarget } from "@workspace/contracts"

import { Button } from "@workspace/ui/components/button"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@workspace/ui/components/input-group"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"
import { Textarea } from "@workspace/ui/components/textarea"

import { SettingsPanel, SettingsRow } from "@/components/settings-panel"
import { queryKeys } from "@/lib/query-options"
import {
  updateBackupExcludes,
  updateBackupLimits,
  type getBackupPolicy,
} from "@/server/backups"

// One target's backup settings: its retention, a platform administrator's
// ceiling on it, and what game server backups leave out. A blank retention
// field inherits the tag default, if any.

type BackupPolicy = Awaited<ReturnType<typeof getBackupPolicy>>

const GIB = 1024 ** 3

interface RetentionDraft {
  days: string
  quantity: string
  size: string
}

interface Retention {
  days: number | null
  quantity: number | null
  sizeBytes: number | null
}

export function BackupTargetSettings({
  tagId,
  isPlatformAdmin,
  name,
  policy,
  relayId,
  target,
}: { name: string } & (
  | {
      isPlatformAdmin: boolean
      policy: BackupPolicy
      relayId: string
      target: BackupTarget
      tagId?: never
    }
  | {
      tagId: string
      policy: TagPolicy
      isPlatformAdmin: true
      relayId?: never
      target?: never
    }
)) {
  const inherited = "inherited" in policy ? policy.inherited : null
  const inheritedText = inherited && tagRetentionText(inherited)
  const minimumDays = "minimumDays" in policy ? policy.minimumDays : null
  const queryClient = useQueryClient()
  const initial = React.useMemo(
    () => ({
      ceiling: retentionDraft({
        days: policy.adminRetentionDays,
        quantity: policy.adminQuantityLimit || null,
        sizeBytes: policy.adminSizeLimitBytes,
      }),
      enabled: policy.adminQuantityLimit !== 0,
      exclude: "exclude" in policy ? policy.exclude.join("\n") : "",
      retention: retentionDraft({
        days: policy.retentionDays,
        quantity: policy.quantityLimit,
        sizeBytes: policy.sizeLimitBytes,
      }),
    }),
    [policy]
  )
  const [draft, setDraft] = React.useState(initial)
  const retention = parseRetention(draft.retention)
  const ceiling = draft.enabled ? parseRetention(draft.ceiling) : null
  const valid = retention !== null && (!draft.enabled || ceiling !== null)
  const changed = JSON.stringify(draft) !== JSON.stringify(initial)

  const save = useMutation({
    mutationFn: async () => {
      if (!retention) return
      if (tagId !== undefined) {
        await updateTagRetention({
          data: {
            id: tagId,
            policy: {
              quantityLimit: retention.quantity,
              retentionDays: retention.days,
              sizeLimitBytes: retention.sizeBytes,
              adminQuantityLimit: ceiling ? ceiling.quantity : 0,
              adminRetentionDays: ceiling?.days ?? null,
              adminSizeLimitBytes: ceiling?.sizeBytes ?? null,
            },
          },
        })
        return
      }
      await Promise.all([
        updateBackupLimits({
          data: {
            quantityLimit: retention.quantity,
            relayId,
            retentionDays: retention.days,
            scope: "user",
            sizeLimitBytes: retention.sizeBytes,
            target,
          },
        }),
        isPlatformAdmin
          ? updateBackupLimits({
              data: {
                // No backups at all turns them off for the target.
                quantityLimit: ceiling ? ceiling.quantity : 0,
                relayId,
                retentionDays: ceiling?.days ?? null,
                scope: "platform",
                sizeLimitBytes: ceiling?.sizeBytes ?? null,
                target,
              },
            })
          : null,
        excludable(target.kind)
          ? updateBackupExcludes({
              data: {
                exclude: draft.exclude
                  .split("\n")
                  .map((line) => line.trim())
                  .filter(Boolean),
                relayId,
                target,
              },
            })
          : null,
      ])
    },
    onSuccess: async () => {
      if (tagId !== undefined)
        await refreshHearthRealtimeTopics(queryClient, ["backup-settings"])
      else
        await queryClient.invalidateQueries({
          queryKey: queryKeys.backups.policy(relayId, target),
        })
      showToast({ message: `${name} backup settings saved`, type: "success" })
    },
  })

  return (
    <div
      className={
        target && excludable(target.kind)
          ? "grid gap-4 lg:grid-cols-2 lg:items-start"
          : "grid gap-4 lg:max-w-3xl"
      }
    >
      <div className="grid gap-4">
        {tagId !== undefined ? (
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              Instance settings override each tag default. The highest matching
              default and the lowest platform ceiling apply to each limit.
            </p>
            {minimumDays !== null ? (
              <p className="text-destructive">
                This tag currently protects backups for at least {minimumDays}{" "}
                days. Saving replaces that protection with limits and may expire
                older backups.
              </p>
            ) : null}
          </div>
        ) : inheritedText ? (
          <p className="text-sm text-muted-foreground">
            From tags · {inheritedText}. Leave a field blank to inherit its tag
            setting.
          </p>
        ) : null}
        <SettingsPanel icon={<History />} title="Retention">
          <RetentionRows
            ceiling={
              isPlatformAdmin || !("effective" in policy)
                ? null
                : {
                    days: policy.effective.adminRetentionDays,
                    quantity: policy.effective.adminQuantityLimit,
                    sizeBytes: policy.effective.adminSizeLimitBytes,
                  }
            }
            inherited={
              inherited
                ? {
                    days: inherited.retentionDays,
                    quantity: inherited.quantityLimit,
                    sizeBytes: inherited.sizeLimitBytes,
                  }
                : undefined
            }
            draft={draft.retention}
            ariaPrefix=""
            onChange={(next) => setDraft({ ...draft, retention: next })}
          />
        </SettingsPanel>
        {isPlatformAdmin ? (
          <SettingsPanel icon={<ShieldCheck />} title="Platform ceiling">
            <SettingsRow label="Allow backups">
              <Switch
                aria-label="Allow backups"
                checked={draft.enabled}
                onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
              />
            </SettingsRow>
            {inherited?.adminQuantityLimit === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                A tag disables backups for this instance.
              </p>
            ) : null}
            {draft.enabled ? (
              <RetentionRows
                ariaPrefix="Ceiling: "
                ceiling={
                  inherited
                    ? {
                        days: inherited.adminRetentionDays,
                        quantity: inherited.adminQuantityLimit,
                        sizeBytes: inherited.adminSizeLimitBytes,
                      }
                    : null
                }
                draft={draft.ceiling}
                onChange={(next) => setDraft({ ...draft, ceiling: next })}
              />
            ) : null}
          </SettingsPanel>
        ) : null}
      </div>
      {target && excludable(target.kind) ? (
        <div className="grid gap-4">
          <SettingsPanel icon={<FolderX />} title="Exclusions">
            <div className="p-4">
              <Textarea
                aria-label="Paths left out of backups, one pattern per line"
                className="min-h-28 font-mono text-xs"
                placeholder={"cache/**\nlogs/*.log\nworld/session.lock"}
                value={draft.exclude}
                onChange={(event) =>
                  setDraft({ ...draft, exclude: event.currentTarget.value })
                }
              />
            </div>
          </SettingsPanel>
        </div>
      ) : null}
      <div className="col-span-full flex items-center justify-end gap-3">
        {changed &&
        tagId !== undefined &&
        minimumDays === null &&
        !save.error ? (
          <p className="mr-auto text-xs text-muted-foreground">
            New limits can expire existing backups at the next cleanup.
          </p>
        ) : null}
        {save.error ? (
          <p className="min-w-0 flex-1 text-xs text-destructive">
            {save.error.message}
          </p>
        ) : null}
        <Button
          disabled={
            (!changed && minimumDays === null) || !valid || save.isPending
          }
          type="button"
          onClick={() => save.mutate()}
        >
          {save.isPending ? <LoaderCircle className="animate-spin" /> : null}
          {minimumDays !== null && !changed ? "Remove protection" : "Save"}
        </Button>
      </div>
    </div>
  )
}

// Newest backups, their total space, and their age. A ceiling the owner
// can't pass shows beside the field it bounds.
function RetentionRows({
  ariaPrefix,
  inherited,
  ceiling,
  draft,
  onChange,
}: {
  ariaPrefix: string
  inherited?: Retention
  ceiling: Retention | null
  draft: RetentionDraft
  onChange: (draft: RetentionDraft) => void
}) {
  return (
    <>
      <SettingsRow label="Newest backups">
        <RetentionField
          label={`${ariaPrefix}newest backups kept`}
          limit={ceiling?.quantity ?? null}
          placeholder={inherited?.quantity?.toString() ?? "All"}
          step="1"
          unit=""
          value={draft.quantity}
          valid={draft.quantity === "" || wholeAtLeastOne(draft.quantity)}
          onChange={(quantity) => onChange({ ...draft, quantity })}
        />
      </SettingsRow>
      <SettingsRow label="Total space">
        <RetentionField
          label={`${ariaPrefix}space kept, in GiB`}
          limit={
            ceiling?.sizeBytes === null || ceiling?.sizeBytes === undefined
              ? null
              : gibibytes(ceiling.sizeBytes)
          }
          placeholder={
            inherited?.sizeBytes
              ? String(gibibytes(inherited.sizeBytes))
              : "Any"
          }
          step="any"
          unit="GiB"
          value={draft.size}
          valid={draft.size === "" || Number(draft.size) > 0}
          onChange={(size) => onChange({ ...draft, size })}
        />
      </SettingsRow>
      <SettingsRow label="Age">
        <RetentionField
          label={`${ariaPrefix}days kept`}
          limit={ceiling?.days ?? null}
          placeholder={inherited?.days?.toString() ?? "Forever"}
          step="1"
          unit="days"
          value={draft.days}
          valid={draft.days === "" || wholeAtLeastOne(draft.days)}
          onChange={(days) => onChange({ ...draft, days })}
        />
      </SettingsRow>
    </>
  )
}

function RetentionField({
  label,
  limit,
  onChange,
  placeholder,
  step,
  unit,
  valid,
  value,
}: {
  label: string
  limit: number | null
  onChange: (value: string) => void
  placeholder: string
  step: string
  unit: string
  valid: boolean
  value: string
}) {
  return (
    <>
      {limit !== null ? (
        <span className="type-meta text-muted-foreground tabular-nums">
          up to {limit}
          {unit ? ` ${unit}` : ""}
        </span>
      ) : null}
      <InputGroup className="w-36">
        <InputGroupInput
          aria-invalid={!valid}
          aria-label={label}
          className="tabular-nums"
          inputMode="decimal"
          min="0"
          placeholder={placeholder}
          step={step}
          type="number"
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
        />
        {unit ? (
          <InputGroupAddon align="inline-end">{unit}</InputGroupAddon>
        ) : null}
      </InputGroup>
    </>
  )
}

function retentionDraft(retention: Retention): RetentionDraft {
  return {
    days: retention.days?.toString() ?? "",
    quantity: retention.quantity?.toString() ?? "",
    size:
      retention.sizeBytes === null
        ? ""
        : String(gibibytes(retention.sizeBytes)),
  }
}

// Null when a field isn't a usable limit.
function parseRetention(draft: RetentionDraft): Retention | null {
  const quantity = draft.quantity === "" ? null : Number(draft.quantity)
  const days = draft.days === "" ? null : Number(draft.days)
  const size = draft.size === "" ? null : Number(draft.size)
  if (
    (draft.quantity !== "" && !wholeAtLeastOne(draft.quantity)) ||
    (draft.days !== "" && !wholeAtLeastOne(draft.days)) ||
    (size !== null && !(Number.isFinite(size) && size > 0))
  ) {
    return null
  }
  return {
    days,
    quantity,
    sizeBytes: size === null ? null : Math.max(1, Math.round(size * GIB)),
  }
}

function wholeAtLeastOne(value: string): boolean {
  const number = Number(value)
  return Number.isSafeInteger(number) && number >= 1
}

function gibibytes(bytes: number): number {
  return Math.round((bytes / GIB) * 100) / 100
}

// A game server's folder and a volume are archived file by file, so their
// backups can leave paths out; a database's dump and Kiln's bundle can't.
function excludable(kind: BackupTarget["kind"]): boolean {
  return kind === "instance" || kind === "volume"
}
