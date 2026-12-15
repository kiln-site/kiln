import * as React from "react"
import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
  type QueryClient,
} from "@tanstack/react-query"
import {
  ArrowRight,
  Building2,
  LoaderCircle,
  Plus,
  Trash2,
  User,
  X,
} from "lucide-react"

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
import { Switch } from "@workspace/ui/components/switch"
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { GitHubMark } from "@/components/github-mark"
import { RelativeTime } from "@/components/relative-time"
import type { SourceTrustedAccount } from "@/effect/source-trusted-accounts"
import { githubSourcesQueryOptions, queryKeys } from "@/lib/query-options"
import {
  sourceAccountAvatarUrl,
  sourceAccountPlaceholders,
  sourceAccountProfileUrl,
} from "@/lib/source-accounts"
import {
  addGitHubSourceTrustedAccount,
  deleteGitHubConnection,
  removeGitHubSourceTrustedAccount,
  setGitHubSourceTrustMaintainers,
  startGitHubConnection,
} from "@/server/github-sync"
import type { GitHubConnectionView } from "@/server/github-sync.server"

export function AddSourceDialog({ onClose }: { onClose: () => void }) {
  const [account, setAccount] = React.useState<"organization" | "user">("user")
  const [organization, setOrganization] = React.useState("")
  const [name, setName] = React.useState(randomAppName)
  const start = useMutation({
    mutationFn: () =>
      startGitHubConnection({
        data: {
          account,
          name,
          organization: account === "organization" ? organization : undefined,
        },
      }),
  })
  const nameValid = name.trim().length >= 3 && name.trim().length <= 34
  const canSubmit =
    nameValid &&
    (account === "user" || /^[A-Za-z0-9-]{1,39}$/u.test(organization.trim()))
  // Stays busy while the browser leaves for GitHub.
  const leaving = start.isPending || start.isSuccess

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit || leaving) return
    start.mutate(undefined, {
      // GitHub creates an app from a manifest the browser posts to it.
      onSuccess: (result) => {
        const form = document.createElement("form")
        form.method = "post"
        form.action = result.action
        const field = document.createElement("input")
        field.type = "hidden"
        field.name = "manifest"
        field.value = result.manifest
        form.append(field)
        document.body.append(form)
        form.submit()
      },
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !leaving && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add Source</DialogTitle>
          <DialogDescription className="sr-only">
            Connect an account Kiln reads repositories from.
          </DialogDescription>
        </DialogHeader>
        <form className="grid gap-5" onSubmit={submit}>
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-xs font-medium">Provider</legend>
            <div className="grid grid-cols-2 gap-2">
              <ChoiceCard
                checked
                description="A private GitHub App"
                icon={<GitHubMark className="size-4" />}
                label="GitHub"
                onSelect={() => undefined}
              />
            </div>
          </fieldset>
          <fieldset className="grid gap-2">
            <legend className="mb-1.5 text-xs font-medium">
              Where are your repositories?
            </legend>
            <div className="grid grid-cols-2 gap-2">
              <ChoiceCard
                checked={account === "user"}
                description="Your own repositories"
                icon={<User className="size-4" />}
                label="Personal account"
                onSelect={() => setAccount("user")}
              />
              <ChoiceCard
                checked={account === "organization"}
                description="Needs an org owner"
                icon={<Building2 className="size-4" />}
                label="Organization"
                onSelect={() => setAccount("organization")}
              />
            </div>
            {account === "organization" ? (
              <Field label="Organization" hint="As in github.com/name">
                <Input
                  autoFocus
                  value={organization}
                  placeholder="my-org"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) =>
                    setOrganization(event.currentTarget.value)
                  }
                />
              </Field>
            ) : null}
          </fieldset>
          <Field label="App name" hint="Unique on GitHub">
            <Input
              value={name}
              maxLength={34}
              autoComplete="off"
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </Field>
          {start.error ? <DialogError error={start.error} /> : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={leaving}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit || leaving}>
              {leaving ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <GitHubMark />
              )}
              Continue to GitHub
              <ArrowRight />
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function DeleteSourceDialog({
  source,
  onClose,
}: {
  source: GitHubConnectionView
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const remove = useMutation({
    mutationFn: () => deleteGitHubConnection({ data: { id: source.id } }),
    onSuccess: async () => {
      await invalidateSources(queryClient)
      showToast({ message: "Source deleted", type: "success" })
      onClose()
    },
  })
  const account = source.installation?.accountLogin ?? source.appName

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !remove.isPending && onClose()}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Delete source</DialogTitle>
          <DialogDescription>
            Kiln {source.installation ? "uninstalls its app from" : "forgets"}{" "}
            {account}
            {source.syncCount > 0
              ? ` and deletes ${source.syncCount} ${source.syncCount === 1 ? "sync" : "syncs"}`
              : ""}
            . Files already synced stay where they are.
          </DialogDescription>
        </DialogHeader>
        {remove.error ? <DialogError error={remove.error} /> : null}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={remove.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => remove.mutate()}
          >
            {remove.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Trash2 />
            )}
            Delete source
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Whose pushes deploy a source's apps on their own. Reads the source from
 * the list, so each change shows as soon as it lands.
 */
export function TrustedAccountsDialog({
  sourceId,
  onClose,
}: {
  sourceId: string
  onClose: () => void
}) {
  const queryClient = useQueryClient()
  const { data: source } = useSuspenseQuery({
    ...githubSourcesQueryOptions(),
    select: (data) => data.sources.find((item) => item.id === sourceId),
  })
  const [entry, setEntry] = React.useState("")
  const add = useMutation({
    mutationFn: (account: string) =>
      addGitHubSourceTrustedAccount({
        data: { account, connectionId: sourceId },
      }),
    onSuccess: async () => {
      setEntry("")
      await invalidateSources(queryClient)
    },
  })
  const remove = useMutation({
    mutationFn: (account: SourceTrustedAccount) =>
      removeGitHubSourceTrustedAccount({
        data: {
          connectionId: sourceId,
          id: account.id,
          provider: account.provider,
        },
      }),
    onSuccess: () => invalidateSources(queryClient),
  })
  const maintainers = useMutation({
    mutationFn: (enabled: boolean) =>
      setGitHubSourceTrustMaintainers({
        data: { connectionId: sourceId, enabled },
      }),
    onSuccess: () => invalidateSources(queryClient),
  })
  // Deleted meanwhile, as from another tab.
  React.useEffect(() => {
    if (!source) onClose()
  }, [source, onClose])
  if (!source) return null

  const accounts = source.trustedAccounts
  const trustMaintainers = maintainers.isPending
    ? maintainers.variables
    : source.trustMaintainers
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const account = entry.trim()
    if (account && !add.isPending) add.mutate(account)
  }
  const error = add.error ?? remove.error ?? maintainers.error

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Trusted accounts</DialogTitle>
          <DialogDescription>
            Only their pushes deploy apps automatically.
          </DialogDescription>
        </DialogHeader>
        <form className="flex gap-2" onSubmit={submit}>
          <Input
            aria-label="Account"
            autoComplete="off"
            autoFocus
            className="min-w-0 flex-1"
            maxLength={200}
            placeholder={sourceAccountPlaceholders[source.provider]}
            spellCheck={false}
            value={entry}
            onChange={(event) => setEntry(event.currentTarget.value)}
          />
          <Button type="submit" disabled={entry.trim() === "" || add.isPending}>
            {add.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Plus />
            )}
            Add
          </Button>
        </form>
        <div className="max-h-72 overflow-y-auto rounded-md border border-border/75 bg-background/35">
          <table className="w-full table-fixed border-collapse">
            <thead className="sticky top-0 z-10 bg-[color-mix(in_oklab,var(--surface-overlay)_92%,transparent)] backdrop-blur">
              <tr className="type-technical-label text-left text-muted-foreground">
                <th className="px-3 py-2 font-normal">Account</th>
                <th className="w-32 px-3 py-2 font-normal">Added</th>
                <th className="w-11 px-1 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60 border-t border-border/60">
              {accounts.length === 0 ? (
                <tr>
                  <td
                    colSpan={3}
                    className="type-support px-3 py-4 text-center text-muted-foreground"
                  >
                    {trustMaintainers
                      ? "Only maintainers can deploy."
                      : "Anyone's push deploys."}
                  </td>
                </tr>
              ) : (
                accounts.map((account) => (
                  <tr key={`${account.provider}:${account.id}`}>
                    <td className="px-3 py-2">
                      <a
                        className="flex min-w-0 items-center gap-2 text-xs font-medium hover:text-primary-ink"
                        href={sourceAccountProfileUrl(
                          account.provider,
                          account.login
                        )}
                        rel="noreferrer"
                        target="_blank"
                      >
                        <img
                          alt=""
                          className="size-5 shrink-0 rounded-full border bg-background"
                          loading="lazy"
                          src={sourceAccountAvatarUrl(
                            account.provider,
                            account.id
                          )}
                        />
                        <span className="truncate">{account.login}</span>
                      </a>
                    </td>
                    <td className="type-meta px-3 py-2 text-muted-foreground">
                      <RelativeTime timestamp={account.addedAt} />
                    </td>
                    <td className="px-1 py-1 text-right">
                      <Button
                        aria-label={`Remove ${account.login}`}
                        className="text-muted-foreground hover:text-destructive"
                        disabled={remove.isPending}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                        onClick={() => remove.mutate(account)}
                      >
                        {remove.isPending &&
                        remove.variables.provider === account.provider &&
                        remove.variables.id === account.id ? (
                          <LoaderCircle className="animate-spin" />
                        ) : (
                          <X />
                        )}
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
          <span className="min-w-0">
            <span className="block text-xs font-medium">
              Always Trust Maintainers
            </span>
            <span className="type-support block text-muted-foreground">
              Repository admins and maintainers can deploy too.
            </span>
          </span>
          <Switch
            checked={trustMaintainers}
            disabled={maintainers.isPending}
            onCheckedChange={(enabled) => maintainers.mutate(enabled)}
          />
        </label>
        {error ? <DialogError error={error} /> : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Sources and the syncs that count them change together. */
export function invalidateSources(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.github.sources }),
    queryClient.invalidateQueries({ queryKey: queryKeys.github.overview }),
  ])
}

function ChoiceCard({
  checked,
  description,
  icon,
  label,
  onSelect,
}: {
  checked: boolean
  description: string
  icon: React.ReactNode
  label: string
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      className={cn(
        "flex items-start gap-2.5 rounded-lg border p-3 text-left transition-colors",
        checked
          ? "border-primary bg-primary/10"
          : "hover:border-foreground/25 hover:bg-accent/30"
      )}
      onClick={onSelect}
    >
      <span
        className={cn(
          "mt-0.5 shrink-0",
          checked ? "text-primary-ink" : "text-muted-foreground"
        )}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className="block text-xs font-semibold">{label}</span>
        <span className="type-support block text-muted-foreground">
          {description}
        </span>
      </span>
    </button>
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
      <span className="mb-1.5 flex items-center justify-between gap-3 text-xs font-medium">
        {label}
        {hint ? (
          <span className="font-normal text-muted-foreground">{hint}</span>
        ) : null}
      </span>
      {children}
    </label>
  )
}

function DialogError({ error }: { error: Error }) {
  return (
    <p role="alert" className="text-xs text-destructive">
      {error.message}
    </p>
  )
}

// Short words for a default app name, `kiln-<adjective>-<noun>`. App names
// are unique across GitHub, so a random pair rarely collides.
const appNameAdjectives = [
  "amber",
  "ashen",
  "brave",
  "bright",
  "cobalt",
  "coral",
  "dusky",
  "ember",
  "fabled",
  "frosty",
  "golden",
  "hidden",
  "lucky",
  "lunar",
  "mellow",
  "misty",
  "molten",
  "quiet",
  "rapid",
  "rustic",
  "silver",
  "smoky",
  "solar",
  "stormy",
  "sunny",
  "swift",
  "velvet",
  "wild",
] as const
const appNameNouns = [
  "anvil",
  "beacon",
  "brick",
  "cinder",
  "cobble",
  "comet",
  "crater",
  "falcon",
  "flint",
  "forge",
  "glaze",
  "harbor",
  "hearth",
  "ingot",
  "kettle",
  "lantern",
  "marble",
  "pebble",
  "quartz",
  "raven",
  "spark",
  "summit",
  "tinder",
  "torch",
  "willow",
  "wren",
] as const

function randomAppName() {
  const [adjective = 0, noun = 0] = crypto.getRandomValues(new Uint32Array(2))
  return `kiln-${appNameAdjectives[adjective % appNameAdjectives.length]}-${
    appNameNouns[noun % appNameNouns.length]
  }`
}
