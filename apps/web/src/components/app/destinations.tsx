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
} from "@/server/app-destinations"
import { Link } from "@tanstack/react-router"

const destinations = queryOptions({
  queryKey: ["app-destinations"],
  queryFn: () => getAppDestinations(),
  refetchOnWindowFocus: "always",
})
export function DestinationField({
  kind,
  label,
  value,
  disabled,
  onChange,
}: {
  kind: string
  label: string
  value: string
  disabled: boolean
  onChange: (id: string | undefined) => void
}) {
  const { data, error, isPending } = useQuery(destinations)
  const choices = data?.filter((d) => d.kind === kind)
  return (
    <div className="space-y-1 text-xs">
      <label className="block font-medium">
        {label}
        <select
          className="mt-1 block h-9 w-full rounded-md border bg-background px-2"
          required
          disabled={disabled || isPending}
          value={value}
          onChange={(e) => onChange(e.currentTarget.value || undefined)}
        >
          <option value="">
            {isPending ? "Loading…" : "Select a destination"}
          </option>
          {choices?.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>
      {error && <p className="text-destructive">{error.message}</p>}
      <p className="text-muted-foreground">
        This App receives a copy of your bucket credentials.{" "}
        <Link className="underline" target="_blank" to="/backups/destinations">
          Manage App destinations
        </Link>
      </p>
    </div>
  )
}

export function AppDestinations({
  sources,
  privateNetwork,
}: {
  sources: ReadonlyArray<{
    name: string
    endpoint: string
    region: string
    forcePathStyle: boolean
  }>
  privateNetwork: boolean
}) {
  const client = useQueryClient()
  const { data, error } = useQuery(destinations)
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
  const forget = useMutation({
    mutationFn: (args: Parameters<typeof deleteAppDestination>[0]) =>
      deleteAppDestination(args),
    onSuccess: () => {
      showToast({
        type: "success",
        message:
          "Forgot the saved connection. Existing Apps keep their credentials.",
      })
      return refresh()
    },
    onError: (e) => showToast({ message: e.message, type: "error" }),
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
        Only you can select these connections. Use a dedicated bucket and
        restricted key per service. Apps and their managers can read the copied
        credentials. Forgetting a connection leaves existing Apps and objects
        intact. Revoke keys at the provider.
      </p>
      {error && <p className="text-destructive">{error.message}</p>}
      {data?.map((d) => (
        <div
          className="flex items-center justify-between gap-2 text-sm"
          key={d.id}
        >
          <span>
            {d.name} · {d.kind.toUpperCase()}
          </span>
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
      ))}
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
                ["bucket", "Dedicated bucket", ""],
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
          <Button type="submit" disabled={add.isPending}>
            {add.isPending ? "Verifying…" : "Verify and save"}
          </Button>
        </form>
      )}
    </section>
  )
}
