import { useQuery } from "@tanstack/react-query"
import { formatCliHours } from "@/lib/security-policies"
import { queryKeys } from "@/lib/query-options"
import { getCliWriteLimit } from "@/server/cli"
import * as React from "react"
import type { CliAccessDuration, CliAccessMode } from "@workspace/contracts"
import { cliAccessDurationSchema } from "@workspace/contracts/cli"
import {
  Check,
  ChevronsUpDown,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
  Terminal,
  UserRoundPlus,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@workspace/ui/components/dropdown-menu"
import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import { showToast } from "@workspace/ui/components/sonner"
import { Switch } from "@workspace/ui/components/switch"

import { UserAvatar } from "@/components/account-avatar"
import { HearthMark } from "@/components/hearth-mark"
import type { CliAuthorizationRequest } from "@/effect/cli-access"
import { recoverPromise } from "@/effect/promise"
import type { AuthenticatedUser } from "@/lib/auth-session"
import {
  maximumBrowserAccounts,
  type BrowserAccount,
} from "@/lib/browser-accounts"
import { approveCliAuthorization, denyCliAuthorization } from "@/server/cli"

type AuthorizationResult = "approved" | "denied" | null

/** An account the CLI can be linked as. */
interface LinkableAccount {
  email: string
  name: string
  /** None for the active account alone, whose picture the icon index has. */
  pictureDigest?: string | null
  // The browser session to act as; none for the active account when this
  // browser holds no other.
  sessionId: string | null
  userId: string
  active: boolean
}

export function CliAuthorizationPage({
  accountHint,
  accounts,
  defaultAccessDays,
  request,
  requestError,
  returnTo,
  user,
  onCodeSubmit,
}: {
  accountHint: string | null
  accounts: ReadonlyArray<BrowserAccount>
  defaultAccessDays: number
  request: CliAuthorizationRequest | null
  requestError: string | null
  /** This page's own path, to come back to after adding an account. */
  returnTo: string
  user: AuthenticatedUser
  onCodeSubmit: (code: string) => void
}) {
  const linkable = React.useMemo<ReadonlyArray<LinkableAccount>>(
    () =>
      accounts.length > 0
        ? accounts
        : [
            {
              active: true,
              email: user.email,
              name: user.name,
              sessionId: null,
              userId: user.id,
            },
          ],
    [accounts, user.email, user.id, user.name]
  )
  const hinted = accountHint
    ? (linkable.find((account) => sameEmail(account.email, accountHint)) ??
      null)
    : null
  // Another account can be signed in only beside a real browser session,
  // and only up to the browser's limit.
  const canAdd =
    linkable.some((account) => account.sessionId !== null) &&
    linkable.length < maximumBrowserAccounts
  // The hinted account when it's signed in here, else the active one.
  const [choice, setChoice] = React.useState(
    () =>
      (hinted ?? linkable.find((account) => account.active) ?? linkable[0])
        ?.userId
  )
  const selected =
    linkable.find((account) => account.userId === choice) ?? linkable[0]
  const missingHint = request && accountHint && !hinted ? accountHint : null
  // A toast, so the page doesn't move to say so.
  React.useEffect(() => {
    if (!missingHint) return
    showToast({
      id: `cli-account-hint:${missingHint}`,
      type: "warning",
      message: `The CLI asked for ${missingHint}, which isn't signed in on this browser.`,
      duration: 10_000,
      ...(canAdd
        ? {
            action: {
              label: "Sign in",
              onClick: () =>
                window.location.assign(addAccountHref(returnTo, missingHint)),
            },
          }
        : {}),
    })
  }, [canAdd, missingHint, returnTo])
  const [mode, setMode] = React.useState<CliAccessMode>("full_access")
  const { data: limit } = useQuery({
    queryKey: [...queryKeys.securityPolicies.writeLimit, selected?.userId],
    enabled: !!request && mode === "full_access",
    queryFn: () =>
      getCliWriteLimit({
        data: selected?.sessionId ? { sessionId: selected.sessionId } : {},
      }),
  })
  const maximum = mode === "full_access" ? limit : null
  const [duration, setDuration] = React.useState<CliAccessDuration | "maximum">(
    "30d"
  )
  const choiceHours = {
    "1h": 1,
    "1d": 24,
    "1w": 168,
    "30d": defaultAccessDays * 24,
  }
  const effectiveDuration =
    maximum &&
    (duration === "maximum" ||
      (duration !== "indefinite" && choiceHours[duration] >= maximum))
      ? maximum
      : duration === "maximum"
        ? "30d"
        : duration
  const [pending, setPending] = React.useState<"approve" | "deny" | null>(null)
  const [result, setResult] = React.useState<AuthorizationResult>(null)

  if (!request) {
    return <CliCodeEntry error={requestError} onSubmit={onCodeSubmit} />
  }

  async function approve() {
    if (!request || pending) return
    setPending("approve")
    const failure = await recoverPromise(
      async () => {
        await approveCliAuthorization({
          data: {
            duration: effectiveDuration,
            mode,
            userCode: request.userCode,
            // Named even for the active account: another tab may have
            // switched accounts since this page loaded.
            ...(selected?.sessionId ? { sessionId: selected.sessionId } : {}),
          },
        })
        return null
      },
      (cause) => cause
    )
    setPending(null)
    if (failure) {
      showToast({
        type: "error",
        message: errorMessage(failure, "Could not link this CLI."),
      })
      return
    }
    setResult("approved")
  }

  async function deny() {
    if (!request || pending) return
    setPending("deny")
    const failure = await recoverPromise(
      async () => {
        await denyCliAuthorization({ data: { userCode: request.userCode } })
        return null
      },
      (cause) => cause
    )
    setPending(null)
    if (failure) {
      showToast({
        type: "error",
        message: errorMessage(failure, "Could not deny this request."),
      })
      return
    }
    setResult("denied")
  }

  if (result) {
    return (
      <CliAuthorizationShell>
        <div className="border border-primary/20 bg-primary/6 p-5">
          <span className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Check className="size-5" />
          </span>
          <h1 className="mt-5 font-heading text-2xl font-semibold tracking-[-0.04em]">
            {result === "approved" ? "CLI linked" : "Request denied"}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            {result === "approved"
              ? `${request.name} is signed in as ${selected?.email ?? "your account"}. You can close this window.`
              : `${request.name} was not given access. You can close this window.`}
          </p>
        </div>
      </CliAuthorizationShell>
    )
  }

  return (
    <CliAuthorizationShell>
      <div className="flex items-start gap-4 border-b pb-5">
        <span className="grid size-11 shrink-0 place-items-center rounded-xl border bg-card shadow-sm">
          <Terminal className="size-5" />
        </span>
        <div className="min-w-0">
          <p className="type-technical-label text-primary-ink">
            Device authorization
          </p>
          <h1 className="mt-1 truncate font-heading text-2xl font-semibold tracking-[-0.04em]">
            Link {request.name}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            This CLI will act as the account you choose and keep the permissions
            it already has in Hearth.
          </p>
        </div>
      </div>

      <div className="grid gap-5 py-5">
        <AccountChoice
          accounts={linkable}
          canAdd={canAdd}
          choice={choice}
          disabled={pending !== null}
          returnTo={returnTo}
          onChoose={setChoice}
        />

        <div className="flex items-center justify-between border bg-muted/25 px-3 py-2.5">
          <span className="type-code flex items-center gap-2 text-muted-foreground">
            <KeyRound className="size-3.5" /> Authorization code
          </span>
          <code className="text-sm font-semibold tracking-[0.18em]">
            {request.userCode}
          </code>
        </div>

        <div className="flex items-start gap-3 border p-3.5">
          <Switch
            aria-label="Read-only access"
            className="mt-0.5"
            checked={mode === "read_only"}
            onCheckedChange={(checked) => {
              const nextMode = checked ? "read_only" : "full_access"
              setMode(nextMode)
              if (!checked && duration === "indefinite") setDuration("30d")
            }}
          />
          <span>
            <span className="flex items-center gap-2 text-sm font-medium">
              <ShieldCheck className="size-4 text-primary-ink" /> Read-only
              access
            </span>
            <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
              Allow discovery, logs, and file reads. Block power, console, file
              writes, and uploads.
            </span>
          </span>
        </div>

        <div className="grid gap-2 text-xs font-medium">
          <span id="cli-access-duration-label">Access duration</span>
          <Select
            value={
              typeof effectiveDuration === "number"
                ? "maximum"
                : effectiveDuration
            }
            onValueChange={(value) => {
              if (value === "maximum") return setDuration(value)
              const parsed = cliAccessDurationSchema.safeParse(value)
              if (parsed.success) setDuration(parsed.data)
            }}
          >
            <SelectTrigger
              id="cli-access-duration"
              aria-labelledby="cli-access-duration-label"
              className="h-10 w-full [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:truncate"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(!maximum || choiceHours["1h"] < maximum) && (
                <SelectItem value="1h">1 hour</SelectItem>
              )}
              {(!maximum || choiceHours["1d"] < maximum) && (
                <SelectItem value="1d">1 day</SelectItem>
              )}
              {(!maximum || choiceHours["1w"] < maximum) && (
                <SelectItem value="1w">1 week</SelectItem>
              )}
              {(!maximum || choiceHours["30d"] < maximum) && (
                <SelectItem value="30d">
                  {defaultAccessDays} days (default)
                </SelectItem>
              )}
              {maximum ? (
                <SelectItem value="maximum">
                  {formatCliHours(maximum)} (policy limit)
                </SelectItem>
              ) : null}
              <SelectItem value="indefinite" disabled={mode !== "read_only"}>
                Indefinite — read-only only
              </SelectItem>
            </SelectContent>
          </Select>
          {maximum ? (
            <span className="text-muted-foreground">
              Write access is limited to {formatCliHours(maximum)} for this
              account.
            </span>
          ) : null}
        </div>
      </div>

      {/* Fixed widths, so no label or spinner moves the other button. */}
      <div className="flex items-center justify-end gap-2 border-t pt-4">
        <Button
          type="button"
          variant="ghost"
          className="w-20"
          disabled={pending !== null}
          onClick={() => void deny()}
        >
          {pending === "deny" ? (
            <LoaderCircle className="animate-spin" />
          ) : null}
          Deny
        </Button>
        <Button
          type="button"
          className="w-36"
          disabled={pending !== null}
          onClick={() => void approve()}
        >
          {pending === "approve" ? (
            <LoaderCircle className="animate-spin" />
          ) : null}
          Authorize CLI
        </Button>
      </div>
    </CliAuthorizationShell>
  )
}

/**
 * Which account the CLI is linked as: any signed in on this browser. Choosing one here leaves every tab on the
 * account it uses. A dropdown, so choosing never moves the page.
 */
function AccountChoice({
  accounts,
  canAdd,
  choice,
  disabled,
  returnTo,
  onChoose,
}: {
  accounts: ReadonlyArray<LinkableAccount>
  canAdd: boolean
  choice: string | undefined
  disabled: boolean
  returnTo: string
  onChoose: (choice: string) => void
}) {
  const several = accounts.length > 1
  const chosen = accounts.find((account) => account.userId === choice)
  const onlyChoice = !several && !canAdd
  return (
    <div className="grid gap-2">
      <span id="cli-account-label" className="text-xs font-medium">
        Link as
      </span>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          aria-labelledby="cli-account-label"
          disabled={disabled || onlyChoice}
          className="flex h-14 w-full items-center gap-3 border border-input/90 bg-input/20 px-3 text-left transition-colors outline-none hover:bg-accent/40 focus-visible:border-ring/75 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none data-[state=open]:bg-accent/40 [&:disabled_[data-chevron]]:invisible"
        >
          {chosen ? (
            <AccountRow
              avatar={
                <UserAvatar
                  name={chosen.name}
                  pictureDigest={chosen.pictureDigest}
                  userId={chosen.userId}
                />
              }
              title={chosen.name}
              subtitle={chosen.email}
            />
          ) : null}
          <ChevronsUpDown
            data-chevron
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-(--radix-dropdown-menu-trigger-width)">
          <DropdownMenuRadioGroup value={choice ?? ""} onValueChange={onChoose}>
            {accounts.map((account) => (
              <DropdownMenuRadioItem
                key={account.userId}
                value={account.userId}
                className="gap-3 py-2"
              >
                <AccountRow
                  avatar={
                    <UserAvatar
                      name={account.name}
                      pictureDigest={account.pictureDigest}
                      userId={account.userId}
                    />
                  }
                  title={account.name}
                  subtitle={account.email}
                />
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {canAdd ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild className="gap-3 py-2">
                <a href={addAccountHref(returnTo)}>
                  <span className="grid size-6 shrink-0 place-items-center border border-dashed">
                    <UserRoundPlus className="size-3.5" />
                  </span>
                  Use another account
                </a>
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {several || canAdd ? (
        <p className="text-xs text-muted-foreground">
          Choosing an account here doesn't switch your Kiln tabs.
        </p>
      ) : null}
    </div>
  )
}

/** One account, on one fixed-height row: in the trigger and the menu. */
function AccountRow({
  avatar,
  subtitle,
  title,
}: {
  avatar: React.ReactNode
  subtitle: string
  title: string
}) {
  return (
    <>
      {avatar}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {subtitle}
        </span>
      </span>
    </>
  )
}

/** Signs another account in, then comes back here. */
function addAccountHref(returnTo: string, email?: string) {
  const search = new URLSearchParams({ addAccount: "true" })
  if (email) search.set("email", email)
  search.set("redirect", returnTo)
  return `/?${search}`
}

function sameEmail(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase()
}

function CliCodeEntry({
  error,
  onSubmit,
}: {
  error: string | null
  onSubmit: (code: string) => void
}) {
  const [code, setCode] = React.useState("")
  return (
    <CliAuthorizationShell>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          onSubmit(code)
        }}
      >
        <Terminal className="size-6 text-primary-ink" />
        <h1 className="mt-5 font-heading text-2xl font-semibold tracking-[-0.04em]">
          Link a CLI
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Enter the code printed by <code>kiln login</code>.
        </p>
        <Input
          value={code}
          onChange={(event) => setCode(event.target.value.toUpperCase())}
          placeholder="ABCD-2345"
          autoComplete="one-time-code"
          className="mt-5 h-11 font-mono tracking-[0.18em] uppercase"
          maxLength={9}
          autoFocus
          required
        />
        {error ? (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <Button type="submit" className="mt-3 w-full" disabled={!code.trim()}>
          Continue
        </Button>
      </form>
    </CliAuthorizationShell>
  )
}

function CliAuthorizationShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative grid min-h-dvh grid-cols-[minmax(0,1fr)] place-items-center overflow-hidden bg-background p-5">
      <div className="pointer-events-none absolute inset-0 bg-[image:var(--ambient-grid)] [mask-image:radial-gradient(ellipse_75%_75%_at_50%_45%,black,transparent)] bg-[size:64px_64px]" />
      <section className="relative w-full max-w-lg border bg-card/92 p-5 shadow-xl backdrop-blur-sm sm:p-7">
        <HearthMark className="absolute top-4 right-4 size-7 rounded-lg opacity-75" />
        {children}
      </section>
    </main>
  )
}

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback
}
