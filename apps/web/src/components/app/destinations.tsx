import {
  gatewaySelection,
  type BrickInput,
  type BrickVariableValue,
} from "@workspace/contracts"
import * as React from "react"
import {
  queryOptions,
  useQuery,
  useQueryClient,
  useMutation,
} from "@tanstack/react-query"
import { showToast } from "@workspace/ui/components/sonner"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  getAppDestinations,
  createAppDestination,
  deleteAppDestination,
  forgetUnusedStorage,
  updateAppDestination,
} from "@/server/app-destinations"
import { Link } from "@tanstack/react-router"
import { ConfirmDialog } from "@/components/network/network-page"

const destinations = queryOptions({
  queryKey: ["app-destinations"],
  queryFn: () => getAppDestinations(),
  refetchOnWindowFocus: "always",
})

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
  const { data, error, isPending } = useQuery(destinations)
  const first = inputs[0]
  if (!first) return null
  const choices = data?.filter(
    (d) => d.relayId === relayId && d.enabled && d.kind === first.destination
  )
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
            </option>
          ))}
        </select>
      </label>
      <p className="text-muted-foreground">
        Kiln creates separate storage for each App automatically. Each App gets
        its own local key. Deleting an App keeps its data.{" "}
        <Link className="underline" target="_blank" to="/backups/destinations">
          Manage App destinations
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

export function AppDestinations({
  sources,
  relays,
  privateNetwork,
}: {
  relays: ReadonlyArray<{ relayId: string; relayName: string }>
  sources: ReadonlyArray<{
    name: string
    endpoint: string
    region: string
    forcePathStyle: boolean
  }>
  privateNetwork: boolean
}) {
  const client = useQueryClient()
  const { data, error } = useQuery({
    ...destinations,
    refetchInterval: (query) =>
      query.state.data?.some(
        (d) => d.pending || d.allocations.some((a) => a.pending)
      )
        ? 5000
        : false,
  })
  const [adding, setAdding] = React.useState(false)
  const [source, setSource] = React.useState("")
  const preset = source === "" ? undefined : sources[Number(source)]
  const refresh = () =>
    client.invalidateQueries({ queryKey: destinations.queryKey })
  const add = useMutation({
    gcTime: 0,
    onSettled: (): void => add.reset(),
    mutationFn: (args: Parameters<typeof createAppDestination>[0]) =>
      createAppDestination(args),
    onSuccess: () => {
      setAdding(false)
      showToast({
        type: "success",
        message: "App destination verified and saved",
      })
      return refresh()
    },
    onError: (e) => showToast({ message: e.message, type: "error" }),
  })
  const [rotating, setRotating] = React.useState<string | null>(null)
  const update = useMutation({
    gcTime: 0,
    onSettled: (): void => update.reset(),
    mutationFn: (args: Parameters<typeof updateAppDestination>[0]) =>
      updateAppDestination(args),
    onSuccess: ({ synced }) => {
      setRotating(null)
      showToast({
        type: "success",
        message: synced
          ? "Relay storage access updated"
          : "Saved. The Relay will apply this change when it reconnects.",
      })
      return refresh()
    },
    onError: (e) => showToast({ type: "error", message: e.message }),
  })
  const forget = useMutation({
    mutationFn: (args: Parameters<typeof deleteAppDestination>[0]) =>
      deleteAppDestination(args),
    onSuccess: () => {
      showToast({
        type: "success",
        message: "Forgot the saved connection. Stored files are unchanged.",
      })
      return refresh()
    },
    onError: (e) => showToast({ message: e.message, type: "error" }),
  })
  const [forgetting, setForgetting] = React.useState<{
    id: string
    name: string
  } | null>(null)
  const forgetStorage = useMutation({
    mutationFn: (id: string) => forgetUnusedStorage({ data: { id } }),
    onSuccess: () => {
      setForgetting(null)
      showToast({
        type: "success",
        message: "Storage forgotten. Files remain in the bucket.",
      })
      return refresh()
    },
  })
  return (
    <section className="mt-5 space-y-3 rounded-xl border bg-card/45 p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-heading text-base font-semibold">
          App destinations
        </h2>
        <Button
          type="button"
          variant="outline"
          disabled={add.isPending}
          onClick={() => setAdding(!adding)}
        >
          {adding ? "Cancel" : "Add App destination"}
        </Button>
      </div>
      <p className="type-support text-muted-foreground">
        Use a separate provider key restricted to kiln/storage/ or the folder in
        advanced settings. Hearth sends it to the selected Relay when an App
        needs it. Apps get local keys. Pauses and key changes take effect when
        the Relay confirms them. Use a compatible Brick such as Loki or Tempo.
        Check bucket retention and replication before sharing storage with
        backups.
      </p>
      {error && <p className="text-destructive">{error.message}</p>}
      {data?.map((d) => (
        <div key={d.id} className="space-y-2 border-t pt-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto break-all">
              {d.name} ·{" "}
              {d.legacy ? (
                "Previous direct connection. Recreate it to use the gateway."
              ) : (
                <>
                  {relays.find((r) => r.relayId === d.relayId)?.relayName ??
                    d.relayId}{" "}
                  · {d.objectPrefix}/{!d.enabled && " · Paused"}
                  {d.pending && " · Waiting for Relay"}
                </>
              )}
            </span>
            {!d.legacy && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={update.isPending}
                  onClick={() => {
                    if (
                      !d.enabled ||
                      window.confirm(
                        "Pause storage for all Apps using this destination? Writes and reads will fail once the Relay applies this change."
                      )
                    )
                      update.mutate({
                        data: { id: d.id, change: { enabled: !d.enabled } },
                      })
                  }}
                >
                  {d.enabled ? "Pause" : "Resume"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={update.isPending}
                  onClick={() => setRotating(rotating === d.id ? null : d.id)}
                >
                  {rotating === d.id ? "Cancel" : "Rotate key"}
                </Button>
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={forget.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    "Forget this saved connection? You will need the keys to save it again."
                  )
                )
                  forget.mutate({ data: { id: d.id } })
              }}
            >
              Forget
            </Button>
          </div>
          {d.allocations.length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer font-medium">
                Storage ({d.allocations.length})
              </summary>
              <ul className="mt-2 space-y-2">
                {d.allocations.map((s) => (
                  <li key={s.id} className="break-all">
                    <span className="font-medium">{s.name}</span> ·{" "}
                    {s.pending
                      ? "Waiting for Relay"
                      : s.writer
                        ? "Writer " +
                          (s.writerName ? s.writerName + " · " : "") +
                          s.writer
                        : "Available to reuse"}{" "}
                    · {s.readers} read-only
                    <code className="block text-muted-foreground">{s.id}</code>
                    {!s.writer && !s.pending && !s.readers && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={forgetStorage.isPending}
                        onClick={() => {
                          forgetStorage.reset()
                          setForgetting({ id: s.id, name: s.name })
                        }}
                      >
                        Forget storage
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {rotating === d.id && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                const form = new FormData(e.currentTarget)
                update.mutate({
                  data: {
                    id: d.id,
                    change: {
                      accessKeyId: String(form.get("access")),
                      secretAccessKey: String(form.get("secret")),
                    },
                  },
                })
              }}
            >
              <label>
                New access key ID
                <Input
                  required
                  type="password"
                  name="access"
                  autoComplete="off"
                />
              </label>
              <label>
                New secret key
                <Input
                  required
                  type="password"
                  name="secret"
                  autoComplete="off"
                />
              </label>
              <Button type="submit" disabled={update.isPending}>
                Verify and rotate
              </Button>
            </form>
          )}
        </div>
      ))}
      {forgetting && (
        <ConfirmDialog
          title={`Forget storage for ${forgetting.name}?`}
          action="Forget storage"
          pending={forgetStorage.isPending}
          error={forgetStorage.error?.message ?? null}
          onOpenChange={(open) => {
            if (!open && !forgetStorage.isPending) setForgetting(null)
          }}
          onConfirm={() => forgetStorage.mutate(forgetting.id)}
        >
          Files will stay in the bucket. Kiln will release the path and you
          won't be able to reattach this storage. This can't be undone.
          <code className="block break-all">{forgetting.id}</code>
        </ConfirmDialog>
      )}
      {adding && (
        <form
          className="space-y-3 text-xs"
          onSubmit={(e) => {
            e.preventDefault()
            const form = new FormData(e.currentTarget)
            const field = (name: string) => String(form.get(name) ?? "")
            add.mutate({
              data: {
                kind: "s3",
                relayId: field("relayId"),
                objectPrefix: field("objectPrefix") || "kiln/storage",
                name: field("name"),
                endpoint: field("endpoint"),
                bucket: field("bucket"),
                region: field("region"),
                accessKeyId: field("accessKeyId"),
                secretAccessKey: field("secretAccessKey"),
                forcePathStyle: form.has("pathStyle"),
                allowPrivateNetwork: form.has("private"),
              },
            })
          }}
        >
          <label className="block">
            Trusted Relay
            <select
              name="relayId"
              required
              className="ml-2 rounded-md border bg-background p-2"
              defaultValue=""
            >
              <option value="">Select a Relay</option>
              {relays.map((r) => (
                <option key={r.relayId} value={r.relayId}>
                  {r.relayName}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            S3-compatible provider
            <select
              className="ml-2 rounded-md border bg-background p-2"
              value={source}
              disabled={add.isPending}
              onChange={(e) => setSource(e.target.value)}
            >
              <option value="">New endpoint</option>
              {sources.map((s, i) => (
                <option key={i} value={i}>
                  Use endpoint from {s.name}
                </option>
              ))}
            </select>
          </label>
          <fieldset
            key={source}
            disabled={add.isPending}
            className="grid gap-3 sm:grid-cols-2"
          >
            {(
              [
                ["name", "Connection name", ""],
                ["bucket", "Bucket", ""],
                ["endpoint", "HTTPS endpoint", preset?.endpoint ?? ""],
                ["region", "Region", preset?.region ?? "us-east-1"],
                ["accessKeyId", "Access key ID", ""],
                ["secretAccessKey", "Secret access key", ""],
              ] as const
            ).map(([name, label, initial]) => (
              <label className="space-y-1" key={name}>
                {label}
                <Input
                  required
                  type={
                    name === "endpoint"
                      ? "url"
                      : name.endsWith("Key") || name === "accessKeyId"
                        ? "password"
                        : "text"
                  }
                  autoComplete="off"
                  name={name}
                  defaultValue={initial}
                />
              </label>
            ))}
            <label>
              <input
                type="checkbox"
                name="pathStyle"
                defaultChecked={preset?.forcePathStyle ?? true}
              />{" "}
              Path-style URLs
            </label>
            {privateNetwork && (
              <label>
                <input type="checkbox" name="private" /> Allow private network
              </label>
            )}
          </fieldset>
          <details>
            <summary className="cursor-pointer font-medium">
              Advanced storage settings
            </summary>
            <label className="mt-2 block space-y-1">
              Root folder
              <Input
                name="objectPrefix"
                defaultValue="kiln/storage"
                maxLength={190}
                disabled={add.isPending}
              />
            </label>
            <p className="mt-1 text-muted-foreground">
              Use the folder allowed by your provider key, without a trailing
              slash. Keep backups outside it.
            </p>
          </details>
          <Button type="submit" disabled={add.isPending}>
            {add.isPending ? "Verifying…" : "Verify and save"}
          </Button>
        </form>
      )}
    </section>
  )
}
