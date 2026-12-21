import { showTagWarning, useNewInstanceTags } from "@/components/tags"
import { BrickSetup } from "@/components/brick-setup"
import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useNavigate, useRouteContext } from "@tanstack/react-router"
import type { Brick } from "@workspace/contracts/brick-recipe"
import { MAXIMUM_INSTANCE_NAME_LENGTH } from "@workspace/contracts/instance-limits"
import { ChevronRight, LoaderCircle, Plus } from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { showToast } from "@workspace/ui/components/sonner"

import type { AddableKind } from "@/components/brick-kinds"
import { OfferedBrickBrowser } from "@/components/offered-brick-browser"
import {
  errorMessage,
  normalizeTld,
  useSetTunnels,
  useTunnels,
  type TunnelsResult,
} from "@/components/tunnel/tunnel-data"
import {
  initialLogin,
  loginComplete,
  TailscaleLoginFields,
  TailscaleLoginHelp,
} from "@/components/tunnel/tunnel-settings"
import { recoverPromise } from "@/effect/promise"
import { notALoginField } from "@/lib/not-a-login-field"
import {
  tunnelsQueryOptions,
  tunnelBricksQueryOptions,
} from "@/lib/query-options"
import { createTunnel } from "@/server/tunnels"

// A tunnel in the Add dialog: the catalogs' tunnel Bricks, and what a new
// one is asked beside the Brick chosen: its name, its first TLD and its
// Tailscale login. It runs nowhere yet; its gateways follow what connects.

export const AddTunnelPane = React.memo(function AddTunnelPane({
  kinds,
  onClose,
  onKindChange,
}: {
  kinds: ReadonlyArray<AddableKind>
  onClose: () => void
  onKindChange: (kind: AddableKind) => void
}) {
  const bricks = useQuery(tunnelBricksQueryOptions())
  const [pending, setPending] = React.useState(false)
  return (
    <OfferedBrickBrowser
      bricks={bricks.data}
      disabled={pending}
      emptyMessage="No tunnel Bricks are in your catalogs."
      error={bricks.error?.message}
      initial={tailscaleBrick}
      kind="tunnel"
      kinds={kinds}
      pending={bricks.isPending}
      onKindChange={onKindChange}
    >
      {(brick) => (
        <NewTunnelForm
          brick={brick}
          onClose={onClose}
          onPendingChange={setPending}
        />
      )}
    </OfferedBrickBrowser>
  )
})

const tailscaleBrick = (bricks: ReadonlyArray<Brick>) =>
  bricks.find((brick) => brick.type === "tailscale")

interface AddTunnelInput {
  brick: string
  login: ReturnType<typeof initialLogin> | { reuseFrom: string }
  name: string
  tld: string
}

function NewTunnelForm({
  brick,
  onClose,
  onPendingChange,
}: {
  brick: Brick | null
  onClose: () => void
  onPendingChange: (pending: boolean) => void
}) {
  const { data: tunnels } = useTunnels()
  const [name, setName] = React.useState("")
  // A TLD is unique across Kiln, so `kiln` only while no tunnel has it.
  const [tld, setTld] = React.useState(() =>
    tunnels.tunnels.some((tunnel) => tunnel.domains.includes("kiln"))
      ? ""
      : "kiln"
  )
  const [login, setLogin] = React.useState(() => initialLogin())
  const owner = useRouteContext({
    from: "/_app",
    select: ({ user }) => user.id,
  })
  const sources = tunnels.tunnels.filter(
    (t) =>
      t.access.configure && t.ownerId === owner && t.integration && !t.cleanup
  )
  const [reuse, setReuse] = React.useState("")
  const source = sources.find((t) => t.id === reuse)
  const tags = useNewInstanceTags("tunnel")
  const add = useAddTunnel({ onClose, onPendingChange, tagIds: tags.ids() })
  const ready =
    brick !== null &&
    name.trim().length > 0 &&
    normalizeTld(tld).length > 0 &&
    (reuse ? !!source : loginComplete(login, true))

  return (
    <BrickSetup
      brick={brick}
      error={add.error ? errorMessage(add.error) : null}
      onClose={onClose}
      submit={
        <Button disabled={!ready || add.isPending} type="submit">
          {add.isPending ? <LoaderCircle className="animate-spin" /> : <Plus />}
          {add.isPending ? "Creating…" : "Create"}
        </Button>
      }
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        if (!ready || !brick || add.isPending) return
        add.mutate({
          brick: brick.source,
          login: source ? { reuseFrom: source.id } : login,
          name: name.trim(),
          tld,
        })
      }}
    >
      <div className="min-w-0 space-y-3">
        <p className="type-technical-label text-muted-foreground">
          Tunnel details
        </p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          A tunnel puts what you connect to it on your Tailscale tailnet, by
          name. Kiln adds a gateway on each Relay something connected runs on.
        </p>
        {tags.field()}
        <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
          <span>Name</span>
          <Input
            {...notALoginField}
            disabled={add.isPending}
            maxLength={MAXIMUM_INSTANCE_NAME_LENGTH}
            placeholder="Home"
            value={name}
            onChange={(event) => setName(event.currentTarget.value)}
          />
        </label>
        <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
          <span>TLD</span>
          <Input
            {...notALoginField}
            className="font-mono"
            disabled={add.isPending}
            placeholder="kiln"
            value={tld}
            onChange={(event) => setTld(event.currentTarget.value)}
          />
          <span className="block font-normal">
            What's connected is named under it, like survival.
            {normalizeTld(tld) || "kiln"}. Add more on its Info page.
          </span>
        </label>
      </div>
      <div className="min-w-0 space-y-3">
        <p className="type-technical-label text-muted-foreground">
          Tailscale login
        </p>
        {sources.length || reuse ? (
          <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
            <span>OAuth client</span>
            <select
              className="block h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground"
              disabled={add.isPending}
              value={reuse}
              onChange={(event) => setReuse(event.currentTarget.value)}
            >
              <option value="">Enter a login</option>
              {sources.map((t) => (
                <option key={t.id} value={t.id}>
                  Reuse from {t.name} (.{t.domains[0]})
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {reuse ? (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {source
              ? "Copies the OAuth client and device tag. Rotate credentials on both tunnels separately. Each tunnel has its own HTTPS root."
              : "Choose another login. That tunnel is no longer available."}
          </p>
        ) : (
          <>
            <TailscaleLoginFields
              compact
              disabled={add.isPending}
              hasSecret={false}
              values={login}
              onChange={setLogin}
            />
            <details className="group text-xs">
              <summary className="flex cursor-pointer list-none items-center gap-1 font-medium text-muted-foreground hover:text-foreground">
                <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
                What the OAuth client needs
              </summary>
              <div className="mt-2">
                <TailscaleLoginHelp tag={login.tag} />
              </div>
            </details>
          </>
        )}
        {add.isPending ? (
          <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
            <LoaderCircle className="mt-0.5 size-3.5 shrink-0 animate-spin" />
            Checking the Tailscale login.
          </p>
        ) : null}
      </div>
    </BrickSetup>
  )
}

/**
 * Makes the tunnel and opens it. A request dropped on the way back is
 * checked against what Hearth now has before it reads as a failure.
 */
function useAddTunnel({
  tagIds,
  onClose,
  onPendingChange,
}: {
  tagIds: string[] | undefined
  onClose: () => void
  onPendingChange: (pending: boolean) => void
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const setTunnels = useSetTunnels()

  // The tunnel made, by its TLD, which no other tunnel has.
  const made = (result: TunnelsResult, input: AddTunnelInput) =>
    result.tunnels.find((tunnel) =>
      tunnel.domains.includes(normalizeTld(input.tld))
    ) ?? null

  const finish = async (result: TunnelsResult, input: AddTunnelInput) => {
    const tunnel = made(result, input)
    if (!tunnel) return false
    setTunnels(result)
    showToast({ message: `${tunnel.name} is ready`, type: "success" })
    onClose()
    await navigate({
      params: { tunnelId: tunnel.id },
      to: "/tunnel/$tunnelId/info",
    })
    return true
  }

  return useMutation({
    mutationFn: (input: AddTunnelInput) =>
      createTunnel({
        data: {
          brick: input.brick,
          ...("reuseFrom" in input.login
            ? input.login
            : {
                clientId: input.login.clientId.trim(),
                clientSecret: input.login.clientSecret.trim(),
                tag: input.login.tag.trim(),
              }),
          domains: [normalizeTld(input.tld)],
          name: input.name,
          tagIds,
        },
      }),
    onMutate: () => onPendingChange(true),
    onSuccess: async (next, input) => {
      showTagWarning(next)
      await finish(next, input)
    },
    onError: async (cause, input) => {
      // The create may have gone through though its answer never arrived.
      const fresh = await recoverPromise(
        () =>
          queryClient.fetchQuery({ ...tunnelsQueryOptions(), staleTime: 0 }),
        () => null
      )
      if (fresh && (await finish(fresh, input))) return
      showToast({
        description: errorMessage(cause),
        duration: 8_000,
        message: "The tunnel wasn't created",
        type: "error",
      })
    },
    onSettled: () => onPendingChange(false),
  })
}
