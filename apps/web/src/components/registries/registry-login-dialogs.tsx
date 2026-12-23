import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  imageRegistry,
  registryHostSchema,
  registryLabel,
} from "@workspace/contracts/registry-logins"
import { Globe, LoaderCircle, Server } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@workspace/ui/components/dialog"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"

import { relayItem } from "@/components/brick-relay-field"
import {
  InstancePickerContent,
  InstancePickerFooterAction,
} from "@/components/instance-picker"
import {
  InstancePickerField,
  PickerPlaceholder,
} from "@/components/instance-picker-field"
import { ConfirmDialog } from "@/components/network/network-page"
import { canManageApps } from "@/lib/destination-access"
import { notALoginField } from "@/lib/not-a-login-field"
import {
  accessCapabilitiesQueryOptions,
  queryKeys,
  relaysQueryOptions,
} from "@/lib/query-options"
import type {
  CreateRegistryLogin,
  RegistryLoginView,
} from "@/lib/registry-logins"
import {
  addRegistryLogin,
  changeRegistryLogin,
  removeRegistryLogin,
} from "@/server/registry-logins"

type Relays = CreateRegistryLogin["relays"]

// Registries people use most, and what each takes as a login that can only
// pull. Any other can be typed.
const knownRegistries: Readonly<Record<string, string>> = {
  "docker.io":
    "Use your Docker Hub username and an access token that can only read.",
  "ghcr.io":
    "Use your GitHub username and a classic personal access token with only read:packages.",
  "quay.io": "Use a robot account that can only read.",
  "registry.gitlab.com": "Use a deploy token with only read_registry.",
}
const anyRegistry = "Use a token that can only pull images."

interface RelayChoice {
  id: string
  name: string
}
const noRelays: ReadonlyArray<RelayChoice> = []

/** Adds a registry login, or changes one. */
export function RegistryLoginDialog({
  image = "",
  login,
  relayId,
  onClose,
  onSaved,
}: {
  /** The image it's added for, whose registry it opens on. */
  image?: string
  /** The one to change; a new one without it. */
  login?: RegistryLoginView
  /** The Relay it's added for, chosen from the start. */
  relayId?: string
  onClose: () => void
  onSaved?: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const [registry, setRegistry] = React.useState(
    () => login?.registry ?? imageRegistry(image) ?? "ghcr.io"
  )
  const [name, setName] = React.useState(login?.name ?? "")
  const [username, setUsername] = React.useState(login?.username ?? "")
  const [password, setPassword] = React.useState("")
  // Until someone chooses, a saved login's stay as they are.
  const [chosenRelays, setRelays] = React.useState<Relays | null>(() =>
    !login && relayId ? [relayId] : null
  )
  const { data: capabilities } = useQuery(accessCapabilitiesQueryOptions())
  const { data: known = noRelays } = useQuery(relaysQueryOptions())
  // Those they may offer it to, and every one it's offered to already, even
  // one whose name isn't known: nothing it's saved for goes unseen.
  const offered = React.useMemo((): ReadonlyArray<RelayChoice> => {
    const already = login?.relayIds ?? []
    const named = known.filter(
      (relay) =>
        already.includes(relay.id) ||
        (capabilities && canManageApps(capabilities, relay.id))
    )
    const unnamed = already.filter((id) => !named.some((r) => r.id === id))
    return [...named, ...unnamed.map((id) => ({ id, name: id }))]
  }, [capabilities, known, login])
  // The only one there is needs no choosing.
  const relays: Relays =
    chosenRelays ??
    (login
      ? login.allRelays
        ? "all"
        : [...login.relayIds]
      : offered.length === 1
        ? [offered[0]!.id]
        : [])

  const host = registryHostSchema.safeParse(registry)
  const renamed = login !== undefined && username.trim() !== login.username
  const passwordNeeded = login === undefined || renamed
  const save = useMutation({
    // The password isn't kept once this closes.
    gcTime: 0,
    mutationFn: async () => {
      const values = {
        name: name.trim() || username.trim(),
        username: username.trim(),
      }
      if (login) {
        const { detached } = await changeRegistryLogin({
          data: {
            id: login.id,
            revision: login.revision,
            ...(values.name !== login.name && { name: values.name }),
            ...(renamed && { username: values.username }),
            ...(password && { password }),
            ...(chosenRelays && { relays: chosenRelays }),
          },
        })
        return { detached, id: login.id }
      }
      const { id } = await addRegistryLogin({
        data: { ...values, password, registry, relays },
      })
      return { detached: 0, id }
    },
    onSuccess: async ({ detached, id }) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.registryLogins.all,
      })
      showToast({
        message:
          detached > 0
            ? `Login saved. ${appsStopped(detached)}`
            : login
              ? "Login saved. Apps use it from their next deploy."
              : "Login saved",
        type: "success",
      })
      onSaved?.(id)
      onClose()
    },
    // One that changed meanwhile opens as it is now.
    onError: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.registryLogins.all,
      }),
  })
  const pending = save.isPending
  const ready =
    host.success &&
    username.trim() !== "" &&
    (password !== "" || !passwordNeeded) &&
    relays.length > 0
  const removedRelay =
    login !== undefined &&
    login.appCount > 0 &&
    relays !== "all" &&
    (login.allRelays || login.relayIds.some((id) => !relays.includes(id)))

  return (
    <Dialog open onOpenChange={(open) => !open && !pending && onClose()}>
      <DialogContent className="max-h-[min(92dvh,52rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {login ? `Edit ${login.name}` : "Add registry login"}
          </DialogTitle>
          <DialogDescription>
            The Apps you pick it for pull private images with it.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          method="post"
          onSubmit={(event) => {
            event.preventDefault()
            // It can open over an App's form, which mustn't submit too.
            event.stopPropagation()
            if (ready && !pending) save.mutate()
          }}
        >
          <Field
            label="Registry"
            hint={
              login
                ? "Add another login for another registry."
                : (host.success && knownRegistries[host.data]) || anyRegistry
            }
          >
            <Input
              autoFocus={!login}
              className="font-mono"
              disabled={pending || login !== undefined}
              list="registry-login-hosts"
              placeholder="ghcr.io"
              spellCheck={false}
              value={registry}
              onChange={(event) => setRegistry(event.currentTarget.value)}
            />
            <datalist id="registry-login-hosts">
              {Object.keys(knownRegistries).map((known) => (
                <option key={known} value={known}>
                  {registryLabel(known)}
                </option>
              ))}
            </datalist>
          </Field>
          <Field label="Username">
            <Input
              {...notALoginField}
              disabled={pending}
              maxLength={255}
              spellCheck={false}
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
            />
          </Field>
          <Field
            label="Password or token"
            hint="Kept encrypted and never shown again. Whoever controls an App that uses it could still read it, so give it as little access as you can."
          >
            <Input
              {...notALoginField}
              disabled={pending}
              placeholder={
                passwordNeeded ? undefined : "Blank keeps the saved one"
              }
              type="password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </Field>
          <Field label="Name">
            <Input
              {...notALoginField}
              disabled={pending}
              maxLength={100}
              placeholder={username.trim() || "The username"}
              value={name}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          <LoginRelays
            admin={capabilities?.isPlatformAdmin === true}
            disabled={pending}
            offered={offered}
            value={relays}
            onChange={setRelays}
          />
          {removedRelay ? (
            <p className="text-xs text-muted-foreground">
              Apps on a Relay you remove stop using this login. They keep
              running, but can’t pull private images until you pick another.
            </p>
          ) : null}
          {save.error ? (
            <p role="alert" className="text-xs text-destructive">
              {save.error.message}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              disabled={pending}
              type="button"
              variant="ghost"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button disabled={!ready || pending} type="submit">
              {pending ? <LoaderCircle className="animate-spin" /> : null}
              {login ? "Save" : "Add login"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function Field({
  children,
  hint,
  label,
}: {
  children: React.ReactNode
  hint?: string
  label: string
}) {
  return (
    <label className="block min-w-0">
      <span className="mb-1.5 block text-xs font-medium">{label}</span>
      {children}
      {hint ? (
        <span className="type-meta mt-1.5 block text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </label>
  )
}

function LoginRelays({
  admin,
  disabled,
  offered,
  value,
  onChange,
}: {
  admin: boolean
  disabled: boolean
  offered: ReadonlyArray<RelayChoice>
  value: Relays
  onChange: (relays: Relays) => void
}) {
  const items = React.useMemo(
    () => offered.map(({ id, name }) => relayItem({ id, name }, null)),
    [offered]
  )
  const selectedKeys = React.useMemo(
    () => new Set(value === "all" ? [] : value),
    [value]
  )
  const toggle = (keys: ReadonlyArray<string>, checked: boolean) => {
    const next = new Set(selectedKeys)
    for (const key of keys) {
      if (checked) next.add(key)
      else next.delete(key)
    }
    onChange([...next])
  }
  const names = items
    .filter((item) => selectedKeys.has(item.key))
    .map((item) => item.name)
  const all = value === "all"
  return (
    <InstancePickerField
      disabled={disabled || (!admin && items.length === 0)}
      label="Relays"
      labelClassName="mb-1.5 block text-xs font-medium"
      title="Relays"
      value={
        <PickerPlaceholder
          icon={
            all ? <Globe className="size-4" /> : <Server className="size-4" />
          }
          meta={
            all
              ? "Those added later too"
              : names.length > 1
                ? names.join(", ")
                : "Whoever manages Apps there can use this login"
          }
          name={
            all
              ? "Every Relay"
              : names.length === 0
                ? "Choose Relays"
                : names.length === 1
                  ? names[0]!
                  : `${names.length} Relays`
          }
        />
      }
    >
      {(close) => (
        <InstancePickerContent
          ariaLabel="Relays"
          emptyMessage="No Relays where you manage Apps"
          favoritesFilter={false}
          filterBar={false}
          footer={
            admin ? (
              <InstancePickerFooterAction
                icon={Globe}
                label="Every Relay"
                onClick={() => {
                  onChange("all")
                  close()
                }}
              />
            ) : undefined
          }
          items={items}
          multiple
          selectedKeys={selectedKeys}
          onSelect={(item) => toggle([item.key], !selectedKeys.has(item.key))}
          onSelectMany={toggle}
        />
      )}
    </InstancePickerField>
  )
}

export function DeleteRegistryLoginDialog({
  login,
  onClose,
}: {
  login: RegistryLoginView
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const remove = useMutation({
    mutationFn: () => removeRegistryLogin({ data: { id: login.id } }),
    onSuccess: async ({ detached }) => {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.registryLogins.all,
      })
      showToast({
        message:
          detached > 0
            ? `Login deleted. ${appsStopped(detached)}`
            : "Login deleted",
        type: "success",
      })
      onClose()
    },
  })
  return (
    <ConfirmDialog
      action="Delete login"
      error={remove.error?.message ?? null}
      pending={remove.isPending}
      title={`Delete ${login.name}?`}
      onConfirm={() => remove.mutate()}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) onClose()
      }}
    >
      {login.appCount > 0
        ? `${login.appCount === 1 ? "An App uses" : `${login.appCount} Apps use`} this ${registryLabel(login.registry)} login. ${login.appCount === 1 ? "It keeps" : "They keep"} running, but can’t pull private images until you pick another.`
        : "No App uses this login."}
    </ConfirmDialog>
  )
}

const appsStopped = (count: number) =>
  count === 1 ? "1 App stopped using it." : `${count} Apps stopped using it.`
