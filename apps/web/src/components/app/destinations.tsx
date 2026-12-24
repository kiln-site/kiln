import { gatewaySelection } from "@workspace/contracts/app-bricks"
import type { BrickInput } from "@workspace/contracts/brick-recipe"
import type { BrickVariableValue } from "@workspace/contracts/relay-instance"
import { useQuery } from "@tanstack/react-query"
import { Link } from "@tanstack/react-router"
import { includesRelay } from "@/lib/app-destination"
import { canManageApps } from "@/lib/destination-access"
import {
  appDestinationsQuery,
  accessCapabilitiesQueryOptions,
} from "@/lib/query-options"

export function GatewayFields({
  relayId,
  inputs,
  variables,
  disabled,
  onChange,
}: {
  relayId: string
  inputs: ReadonlyArray<BrickInput>
  variables: Record<string, BrickVariableValue>
  disabled: boolean
  onChange: (answers: Record<string, string>) => void
}) {
  const { data, error, isPending } = useQuery(appDestinationsQuery)
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const first = inputs[0]
  if (!first) return null
  const eligible = capabilities && canManageApps(capabilities, relayId)
  const choices = eligible
    ? data?.filter(
        (d) =>
          includesRelay(d.relayScope, relayId) &&
          d.enabled &&
          d.kind === first.destination
      )
    : []
  const active = gatewaySelection(String(variables[first.key] ?? ""))
  const selected = choices?.find((d) => d.id === active?.id)
  if (error) return <p className="text-destructive">{error.message}</p>
  return (
    <fieldset
      disabled={disabled}
      className="space-y-2 rounded-lg border p-3 text-xs"
    >
      <label className="block font-medium">
        App destination
        <select
          className="mt-1 block h-9 w-full rounded-md border bg-background px-2"
          required
          value={selected?.id ?? ""}
          onChange={(event) => {
            const id = event.currentTarget.value
            onChange(
              Object.fromEntries(
                inputs.map((input) => [input.key, id ? `gateway:${id}` : ""])
              )
            )
          }}
        >
          <option value="">
            {isPending
              ? "Loading…"
              : choices?.length
                ? "Select a destination"
                : "No active destinations on this Relay"}
          </option>
          {choices?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
              {d.relayScope === "platform" ? " · Platform" : ""}
            </option>
          ))}
        </select>
      </label>
      <p className="text-muted-foreground">
        Kiln creates separate storage for each App automatically. Each App gets
        its own local key. Deleting an App keeps its data.{" "}
        <Link className="underline" target="_blank" to="/backups/destinations">
          Manage destinations
        </Link>
      </p>
      {selected && selected.allocations.length > 0 && (
        <details>
          <summary className="cursor-pointer font-medium">
            Use existing storage
          </summary>
          <p className="mt-2 text-muted-foreground">
            Only reuse compatible data. Each storage location allows one writer.
          </p>
          {inputs.map((input) => {
            const picked = gatewaySelection(String(variables[input.key] ?? ""))
            const fresh = `gateway:${selected.id}`
            return (
              <label className="mt-2 block" key={input.key}>
                {input.label}
                <select
                  className="mt-1 block h-9 w-full rounded-md border bg-background px-2"
                  value={
                    picked?.allocationId ? String(variables[input.key]) : fresh
                  }
                  onChange={(e) =>
                    onChange({ [input.key]: e.currentTarget.value })
                  }
                >
                  <option value={fresh}>Create new storage</option>
                  {selected.allocations.map((s) => (
                    <optgroup key={s.id} label={s.name + " · " + s.id}>
                      <option
                        disabled={!!s.writer || s.pending}
                        value={fresh + ":" + s.id + ":write"}
                      >
                        {s.name} ·{" "}
                        {s.pending
                          ? "Waiting for Relay"
                          : s.writer
                            ? "Writer " + (s.writerName ?? s.writer)
                            : "Read and write"}
                      </option>
                      {!input.requiresWrite && (
                        <option value={fresh + ":" + s.id + ":read"}>
                          {s.name} · Read only
                        </option>
                      )}
                    </optgroup>
                  ))}
                </select>
              </label>
            )
          })}
        </details>
      )}
    </fieldset>
  )
}

/** The name of the App destination a saved answer picked. */
export function GatewayName({ value }: { value: string }) {
  const { data, isPending } = useQuery(appDestinationsQuery)
  const id = gatewaySelection(value)?.id
  if (isPending) return "…"
  return data?.find((one) => one.id === id)?.name ?? "An App destination"
}
