import * as React from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "@tanstack/react-router"
import { Effect } from "effect"
import QRCode from "react-qr-code"
import {
  Check,
  Clipboard,
  Fingerprint,
  KeyRound,
  Laptop,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  MonitorSmartphone,
  Pencil,
  Plus,
  Smartphone,
  Terminal,
  Trash2,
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
import { showToast } from "@workspace/ui/components/sonner"
import { cn } from "@workspace/ui/lib/utils"

import { AccountAvatar } from "@/components/account-avatar"
import { AccountUsernameField } from "@/components/account-username-field"
import { EditableIcon } from "@/components/icon-editor-dialog"
import { RedactedText } from "@/components/redacted-text"
import {
  SettingsEmptyState,
  SettingsPage,
  SettingsPanel,
  SettingsRow,
} from "@/components/settings-panel"
import { ensuringPromise, recoverPromise } from "@/effect/promise"
import { LogOutEverywhereButton } from "@/components/log-out-everywhere-button"
import { authClient } from "@/lib/auth-client"
import type { AuthenticatedUser } from "@/lib/auth-session"
import { clearAppearanceCache } from "@/lib/appearance"
import {
  announceActiveAccount,
  browserAccountsQueryKey,
} from "@/lib/browser-accounts"
import { DISPLAY_NAME_MAX_LENGTH, parseDisplayName } from "@/lib/display-name"
import { isMinecraftUsername } from "@/lib/minecraft-profile"
import { authStateQueryOptions, queryKeys } from "@/lib/query-options"
import { rotateSession } from "@/lib/session-rotation"
import { getCliCredentials, revokeCliCredential } from "@/server/cli"
import {
  resumeBrowserAccountSession,
  signOutBrowserAccountSession,
} from "@/server/browser-accounts"
import {
  getActiveSessions,
  revokeActiveSession,
  revokeAllSessions,
} from "@/server/sessions"
import type { AccountSessionSummary } from "@/effect/account-sessions"

const accountDateFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
})
const relativeTimeFormatter = new Intl.RelativeTimeFormat(undefined, {
  numeric: "auto",
})
const activeSessionsQueryKey = ["account", "active-sessions"] as const
// The CLI names credentials `${hostname} (${platform}/${arch})` by default.
const defaultCliNamePattern = /^(.+) (\([^()\s]+\/[^()\s]+\))$/

type ActiveSession = AccountSessionSummary

interface SetupState {
  backupCodes: Array<string>
  totpURI: string
}

interface TwoFactorFormState {
  open: boolean
  password: string
  setup: SetupState | null
  totpCode: string
}

type TwoFactorFormAction =
  | { type: "patch"; value: Partial<TwoFactorFormState> }
  | { type: "reset" }

const initialTwoFactorFormState: TwoFactorFormState = {
  open: false,
  password: "",
  setup: null,
  totpCode: "",
}

function twoFactorFormReducer(
  state: TwoFactorFormState,
  action: TwoFactorFormAction
): TwoFactorFormState {
  if (action.type === "reset") return initialTwoFactorFormState
  return { ...state, ...action.value }
}

export function AccountSettingsPage({ user }: { user: AuthenticatedUser }) {
  const enabled = !user.isDevelopmentBypass
  return (
    <SettingsPage>
      <fieldset
        disabled={!enabled}
        className={cn(
          "grid min-w-0 gap-4 border-0 p-0",
          !enabled && "opacity-45"
        )}
      >
        <ProfileCard user={user} />
        <div className="grid items-stretch gap-4 lg:grid-cols-2">
          <SettingsPanel icon={<KeyRound />} title="Sign-in">
            <PasswordRow email={user.email} />
            <TwoFactorRow email={user.email} enabled={enabled} />
          </SettingsPanel>
          {enabled ? (
            <PasskeysPanel email={user.email} />
          ) : (
            <DisabledPasskeysPanel />
          )}
        </div>
        <div className="grid items-stretch gap-4 lg:grid-cols-2">
          <SessionsPanel enabled={enabled} />
          <CliCredentialsPanel enabled={enabled} />
        </div>
      </fieldset>
    </SettingsPage>
  )
}

function ProfileCard({ user }: { user: AuthenticatedUser }) {
  const session = authClient.useSession()
  const [displayName, setDisplayName] = React.useState(user.name)
  // The development bypass can have another account's session beneath it.
  const email =
    (user.isDevelopmentBypass ? null : session.data?.user.email) ?? user.email

  return (
    <section
      aria-label="Profile"
      className="min-w-0 overflow-hidden rounded-xl border bg-card/45"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-4 p-4 sm:p-5">
        <div className="flex min-w-0 flex-1 basis-72 items-center gap-4">
          <EditableIcon
            canEdit={!user.isDevelopmentBypass}
            className="size-14 rounded-none border-0 bg-transparent"
            editor={{
              fallback: (
                <AccountAvatar
                  name={displayName}
                  size="lg"
                  className="size-full data-[size=lg]:size-full"
                  fallbackClassName="text-base"
                />
              ),
              fit: "cover",
              // The name is often the person's Minecraft username already.
              minecraftUsername: isMinecraftUsername(displayName)
                ? displayName
                : "",
              noun: "picture",
              subject: { kind: "user", id: user.id },
              title: "Profile picture",
            }}
          >
            <AccountAvatar
              name={displayName}
              size="lg"
              className="data-[size=lg]:size-14"
              fallbackClassName="text-base"
              userId={user.id}
            />
          </EditableIcon>
          <div className="min-w-0">
            <h2 className="type-section-title break-words">{displayName}</h2>
            <div className="mt-1.5 min-w-0">
              <RedactedText
                label="email address"
                value={email}
                className="font-mono text-xs text-muted-foreground"
              />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <DisplayNameAction
            currentDisplayName={displayName}
            onSaved={setDisplayName}
          />
          <EmailAddressAction currentEmail={email} />
        </div>
      </div>
    </section>
  )
}

function DisplayNameAction({
  currentDisplayName,
  onSaved,
}: {
  currentDisplayName: string
  onSaved: (displayName: string) => void
}) {
  const queryClient = useQueryClient()
  const session = authClient.useSession()
  const [open, setOpen] = React.useState(false)
  const [displayName, setDisplayName] = React.useState(currentDisplayName)
  const [pending, setPending] = React.useState(false)

  async function updateDisplayName(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const nextDisplayName = await Effect.runPromise(
      Effect.try({
        try: () => parseDisplayName(displayName),
        catch: (cause) => cause,
      }).pipe(
        Effect.match({
          onFailure: (cause) => {
            showToast({
              message:
                cause instanceof Error ? cause.message : "Enter a display name",
              type: "error",
            })
            return null
          },
          onSuccess: (name) => name,
        })
      )
    )
    if (!nextDisplayName) return

    setPending(true)
    const result = await ensuringPromise(
      () =>
        recoverPromise(
          () => authClient.updateUser({ name: nextDisplayName }),
          (cause) =>
            failedAuthResult(cause, "Could not update your display name")
        ),
      () => setPending(false)
    )
    if (result.error) {
      showToast({
        message: authErrorMessage(
          result.error,
          "Could not update your display name"
        ),
        type: "error",
      })
      return
    }

    onSaved(nextDisplayName)
    setDisplayName(nextDisplayName)
    setOpen(false)
    showToast({ message: "Display name updated.", type: "success" })
    await Promise.all([
      session.refetch(),
      queryClient.invalidateQueries({ queryKey: browserAccountsQueryKey }),
      queryClient.invalidateQueries({ queryKey: queryKeys.auth.state }),
      queryClient.invalidateQueries({
        queryKey: queryKeys.access.capabilities,
      }),
    ])
  }

  function changeOpen(nextOpen: boolean) {
    if (pending) return
    setOpen(nextOpen)
    if (!nextOpen) setDisplayName(currentDisplayName)
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
      >
        <Pencil /> Edit name
      </Button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change display name</DialogTitle>
            <DialogDescription>
              This is how your name appears to other Kiln users.
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={updateDisplayName}>
            <Field label="Display Name" htmlFor="account-display-name">
              <Input
                id="account-display-name"
                type="text"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                autoComplete="name"
                maxLength={DISPLAY_NAME_MAX_LENGTH}
                className="h-10 bg-background/70"
                required
                autoFocus
              />
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => changeOpen(false)}
                disabled={pending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending || !displayName.trim()}>
                {pending ? <LoaderCircle className="animate-spin" /> : null}
                Save name
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

function EmailAddressAction({ currentEmail }: { currentEmail: string }) {
  const queryClient = useQueryClient()
  const router = useRouter()
  const session = authClient.useSession()
  const [open, setOpen] = React.useState(false)
  const [email, setEmail] = React.useState(currentEmail)
  const [code, setCode] = React.useState("")
  const [requestedEmail, setRequestedEmail] = React.useState<string | null>(
    null
  )
  const [pending, setPending] = React.useState<"request" | "verify" | null>(
    null
  )

  React.useEffect(() => setEmail(currentEmail), [currentEmail])

  async function requestEmailChange(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const nextEmail = email.trim().toLowerCase()
    if (nextEmail === currentEmail.toLowerCase()) {
      showToast({
        message: "Enter a different email address.",
        type: "error",
      })
      return
    }

    setPending("request")
    const result = await recoverPromise(
      () => authClient.emailOtp.requestEmailChange({ newEmail: nextEmail }),
      (cause) => failedAuthResult(cause, "Could not send a verification code")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(
          result.error,
          "Could not send a verification code"
        ),
        type: "error",
      })
      return
    }

    setRequestedEmail(nextEmail)
    showToast({
      message: "Verification code sent.",
      type: "success",
    })
  }

  async function confirmEmailChange(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!requestedEmail) return
    const otp = code.replace(/\s/gu, "")
    if (!/^\d{6}$/u.test(otp)) {
      showToast({ message: "Enter the six-digit code", type: "error" })
      return
    }

    setPending("verify")
    const result = await recoverPromise(
      () => authClient.emailOtp.changeEmail({ newEmail: requestedEmail, otp }),
      (cause) => failedAuthResult(cause, "Could not verify the email change")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(
          result.error,
          "Could not verify the email change"
        ),
        type: "error",
      })
      return
    }

    showToast({ message: "Email address changed.", type: "success" })
    changeOpen(false)
    await Promise.all([
      session.refetch(),
      queryClient.invalidateQueries({ queryKey: browserAccountsQueryKey }),
      // The route's user, which the rest of Hearth reads its email from.
      queryClient
        .fetchQuery({ ...authStateQueryOptions(), staleTime: 0 })
        .then(() => router.invalidate()),
    ])
  }

  function changeOpen(nextOpen: boolean) {
    if (pending) return
    setOpen(nextOpen)
    if (!nextOpen) {
      setEmail(currentEmail)
      setCode("")
      setRequestedEmail(null)
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
      >
        Change email
      </Button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change email address</DialogTitle>
            <DialogDescription>
              {requestedEmail
                ? `Enter the code sent to ${requestedEmail}.`
                : `We’ll send a verification code before replacing ${currentEmail}.`}
            </DialogDescription>
          </DialogHeader>
          {requestedEmail ? (
            <form className="grid gap-4" onSubmit={confirmEmailChange}>
              <Field label="Verification code" htmlFor="account-email-code">
                <Input
                  id="account-email-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="000000"
                  className="h-10 bg-background/70 font-mono tracking-[0.22em]"
                  required
                  autoFocus
                />
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setCode("")
                    setRequestedEmail(null)
                  }}
                  disabled={pending !== null}
                >
                  Back
                </Button>
                <Button type="submit" disabled={pending !== null}>
                  {pending === "verify" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  Verify email
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <form className="grid gap-4" onSubmit={requestEmailChange}>
              <Field label="New email address" htmlFor="account-email">
                <Input
                  id="account-email"
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  autoComplete="email"
                  className="h-10 bg-background/70"
                  required
                  autoFocus
                />
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => changeOpen(false)}
                  disabled={pending !== null}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={pending !== null || !email.trim()}
                >
                  {pending === "request" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  Send code
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function PasswordRow({ email }: { email: string }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = React.useState(false)
  const [currentPassword, setCurrentPassword] = React.useState("")
  const [newPassword, setNewPassword] = React.useState("")
  const [confirmation, setConfirmation] = React.useState("")
  const [pending, setPending] = React.useState(false)

  async function changePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const validation = validateNewPassword(newPassword, confirmation)
    if (validation) {
      showToast({ message: validation, type: "error" })
      return
    }

    setPending(true)
    const result = await ensuringPromise(
      () =>
        recoverPromise(
          () =>
            rotateSession(() =>
              authClient.changePassword({
                currentPassword,
                newPassword,
                revokeOtherSessions: true,
              })
            ),
          (cause) => failedAuthResult(cause, "Could not change your password")
        ),
      () => setPending(false)
    )
    if (result.error) {
      showToast({
        message: authErrorMessage(
          result.error,
          "Could not change your password"
        ),
        type: "error",
      })
      return
    }

    showToast({
      message: "Password changed. Other active sessions were signed out.",
      type: "success",
    })
    changeOpen(false)
    await queryClient.invalidateQueries({ queryKey: activeSessionsQueryKey })
  }

  function changeOpen(nextOpen: boolean) {
    if (pending) return
    setOpen(nextOpen)
    if (!nextOpen) {
      setCurrentPassword("")
      setNewPassword("")
      setConfirmation("")
    }
  }

  return (
    <SettingsRow label="Password">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
      >
        Change password
      </Button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change password</DialogTitle>
            <DialogDescription>
              Updating your password will sign out your other active sessions.
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-3" onSubmit={changePassword}>
            <AccountUsernameField email={email} />
            <Field label="Current password" htmlFor="current-password">
              <Input
                id="current-password"
                type="password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                autoComplete="current-password"
                className="h-10 bg-background/70 font-mono"
                required
                autoFocus
              />
            </Field>
            <Field label="New password" htmlFor="new-password">
              <Input
                id="new-password"
                type="password"
                value={newPassword}
                onChange={(event) => setNewPassword(event.target.value)}
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
                className="h-10 bg-background/70 font-mono"
                required
              />
            </Field>
            <Field label="Confirm password" htmlFor="confirm-new-password">
              <Input
                id="confirm-new-password"
                type="password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
                className="h-10 bg-background/70 font-mono"
                required
              />
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => changeOpen(false)}
                disabled={pending}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending}>
                {pending ? <LoaderCircle className="animate-spin" /> : null}
                Update password
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </SettingsRow>
  )
}

function TwoFactorRow({ email, enabled }: { email: string; enabled: boolean }) {
  const session = authClient.useSession()
  const queryClient = useQueryClient()
  const [form, dispatchForm] = React.useReducer(
    twoFactorFormReducer,
    initialTwoFactorFormState
  )
  const [pending, setPending] = React.useState<string | null>(null)
  const { open, password, setup, totpCode } = form
  const twoFactorEnabled =
    enabled &&
    Boolean(Reflect.get(session.data?.user ?? {}, "twoFactorEnabled"))

  async function beginTwoFactor(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending("enable")
    const result = await recoverPromise(
      () => authClient.twoFactor.enable({ password, method: "totp" }),
      (cause) => failedAuthResult(cause, "Could not begin 2FA setup")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(result.error, "Could not begin 2FA setup"),
        type: "error",
      })
      return
    }
    if (!result.data || result.data.method !== "totp") {
      showToast({ message: "Could not begin 2FA setup", type: "error" })
      return
    }
    dispatchForm({ type: "patch", value: { setup: result.data } })
  }

  async function confirmTwoFactor(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const code = totpCode.replace(/\s/gu, "")
    if (!/^\d{6}$/u.test(code)) {
      showToast({ message: "Enter the six-digit code", type: "error" })
      return
    }
    setPending("verify")
    const result = await recoverPromise(
      () => rotateSession(() => authClient.twoFactor.verifyTotp({ code })),
      (cause) => failedAuthResult(cause, "The authenticator code is invalid")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(
          result.error,
          "The authenticator code is invalid"
        ),
        type: "error",
      })
      return
    }
    dispatchForm({ type: "reset" })
    showToast({ message: "Authenticator app enabled.", type: "success" })
    await session.refetch()
    await queryClient.invalidateQueries({ queryKey: activeSessionsQueryKey })
  }

  async function disableTwoFactor(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setPending("disable")
    const result = await recoverPromise(
      () => rotateSession(() => authClient.twoFactor.disable({ password })),
      (cause) => failedAuthResult(cause, "Could not disable 2FA")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(result.error, "Could not disable 2FA"),
        type: "error",
      })
      return
    }
    dispatchForm({ type: "reset" })
    showToast({ message: "Authenticator app disabled.", type: "success" })
    await session.refetch()
    await queryClient.invalidateQueries({ queryKey: activeSessionsQueryKey })
  }

  async function copyRecoveryCodes() {
    if (!setup) return
    const result = await recoverPromise(
      () => navigator.clipboard.writeText(setup.backupCodes.join("\n")),
      (cause) => cause
    )
    if (result) {
      showToast({
        message: authErrorMessage(result, "Could not copy recovery codes"),
        type: "error",
      })
      return
    }
    showToast({ message: "Recovery codes copied.", type: "success" })
  }

  function changeOpen(nextOpen: boolean) {
    if (pending) return
    dispatchForm(
      nextOpen ? { type: "patch", value: { open: true } } : { type: "reset" }
    )
  }

  return (
    <SettingsRow label="Authenticator app">
      <span className="text-xs text-muted-foreground">
        {twoFactorEnabled ? "Enabled" : "Not set up"}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => changeOpen(true)}
      >
        {twoFactorEnabled ? "Manage" : "Set up"}
      </Button>

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent className={setup ? "sm:max-w-xl" : undefined}>
          <DialogHeader>
            <DialogTitle>
              {twoFactorEnabled
                ? "Disable authenticator app"
                : "Set up authenticator app"}
            </DialogTitle>
            <DialogDescription>
              {setup
                ? "Scan the QR code, save your recovery codes, then verify the current code."
                : twoFactorEnabled
                  ? "Confirm your password to remove this second factor."
                  : "Confirm your password to generate an authenticator key."}
            </DialogDescription>
          </DialogHeader>

          {setup && !twoFactorEnabled ? (
            <form className="grid gap-4" onSubmit={confirmTwoFactor}>
              <div className="grid gap-4 sm:grid-cols-[8rem_1fr]">
                <div className="self-start border bg-white p-2.5">
                  <QRCode value={setup.totpURI} className="h-auto w-full" />
                </div>
                <div className="min-w-0">
                  <code className="type-code block truncate border bg-background px-2 py-1.5 text-muted-foreground">
                    {readTotpSecret(setup.totpURI)}
                  </code>
                  <Field label="Six-digit code" htmlFor="account-totp-code">
                    <Input
                      id="account-totp-code"
                      value={totpCode}
                      onChange={(event) =>
                        dispatchForm({
                          type: "patch",
                          value: { totpCode: event.target.value },
                        })
                      }
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      placeholder="000000"
                      className="mt-2 h-9 font-mono tracking-[0.22em]"
                      required
                      autoFocus
                    />
                  </Field>
                </div>
              </div>
              <div>
                <div className="flex items-center justify-between gap-3">
                  <p className="type-label">Recovery codes</p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => void copyRecoveryCodes()}
                  >
                    <Clipboard /> Copy all
                  </Button>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1 border bg-background/65 p-3 sm:grid-cols-5">
                  {setup.backupCodes.map((code) => (
                    <code
                      key={code}
                      className="type-meta text-center font-mono text-foreground"
                    >
                      {code}
                    </code>
                  ))}
                </div>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => changeOpen(false)}
                  disabled={pending !== null}
                >
                  Cancel
                </Button>
                <Button type="submit" disabled={pending !== null}>
                  {pending === "verify" ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Check />
                  )}
                  Verify and enable
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <form
              className="grid gap-4"
              onSubmit={twoFactorEnabled ? disableTwoFactor : beginTwoFactor}
            >
              <AccountUsernameField email={email} />
              <Field label="Current password" htmlFor="totp-password">
                <Input
                  id="totp-password"
                  type="password"
                  value={password}
                  onChange={(event) =>
                    dispatchForm({
                      type: "patch",
                      value: { password: event.target.value },
                    })
                  }
                  autoComplete="current-password"
                  className="h-10 bg-background/70"
                  required
                  autoFocus
                />
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => changeOpen(false)}
                  disabled={pending !== null}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant={twoFactorEnabled ? "destructive" : "default"}
                  disabled={pending !== null}
                >
                  {pending ? (
                    <LoaderCircle className="animate-spin" />
                  ) : twoFactorEnabled ? (
                    <LockKeyhole />
                  ) : null}
                  {twoFactorEnabled ? "Disable" : "Continue"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </SettingsRow>
  )
}

function PasskeysPanel({ email }: { email: string }) {
  const passkeys = authClient.useListPasskeys()
  const session = authClient.useSession()
  const queryClient = useQueryClient()
  const [open, setOpen] = React.useState(false)
  const [passkeyName, setPasskeyName] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [pending, setPending] = React.useState<string | null>(null)

  async function addPasskey(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!("PublicKeyCredential" in window)) {
      showToast({
        message: "This browser does not support passkeys.",
        type: "error",
      })
      return
    }
    setPending("add")
    const confirmation = await recoverPromise(
      () =>
        rotateSession(() =>
          authClient.passwordConfirmation.confirm({ password })
        ),
      (cause) => failedAuthResult(cause, "Could not confirm your password")
    )
    if (confirmation.error) {
      setPending(null)
      setPassword("")
      showToast({
        message: hasAuthErrorCode(confirmation.error, "INVALID_PASSWORD")
          ? "Incorrect password. Try again."
          : authErrorMessage(
              confirmation.error,
              "Could not confirm your password"
            ),
        type: "error",
      })
      return
    }

    setPassword("")
    await Promise.all([
      session.refetch(),
      queryClient.invalidateQueries({ queryKey: activeSessionsQueryKey }),
    ])
    const result = await recoverPromise(
      () =>
        authClient.passkey.addPasskey({
          name: passkeyName.trim() || "Kiln passkey",
        }),
      (cause) => failedAuthResult(cause, "Could not add the passkey")
    )
    setPending(null)
    if (result.error) {
      if (isSessionNotFresh(result.error)) {
        showToast({
          message:
            "Your password confirmation expired. Enter your password and try again.",
          type: "error",
        })
        return
      }
      showToast({
        message: authErrorMessage(result.error, "Could not add the passkey"),
        type: "error",
      })
      return
    }
    setPasskeyName("")
    changeOpen(false)
    showToast({ message: "Passkey added.", type: "success" })
    await passkeys.refetch()
  }

  function changeOpen(nextOpen: boolean) {
    if (pending) return
    setOpen(nextOpen)
    if (!nextOpen) {
      setPasskeyName("")
      setPassword("")
    }
  }

  async function deletePasskey(id: string) {
    setPending(id)
    const result = await recoverPromise(
      () => authClient.passkey.deletePasskey({ id }),
      (cause) => failedAuthResult(cause, "Could not remove the passkey")
    )
    setPending(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(result.error, "Could not remove the passkey"),
        type: "error",
      })
      return
    }
    showToast({ message: "Passkey removed.", type: "success" })
    await passkeys.refetch()
  }

  return (
    <SettingsPanel
      icon={<Fingerprint />}
      title="Passkeys"
      action={<AddPasskeyButton onClick={() => setOpen(true)} />}
    >
      {passkeys.data?.length ? (
        <ul className="divide-y">
          {passkeys.data.map((passkey) => (
            <AccountListItem
              key={passkey.id}
              icon={<Fingerprint />}
              title={passkey.name || "Unnamed passkey"}
              meta={`Added ${formatRelative(passkey.createdAt)}`}
              action={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  aria-label={`Remove ${passkey.name || "passkey"}`}
                  disabled={pending !== null}
                  onClick={() => void deletePasskey(passkey.id)}
                >
                  {pending === passkey.id ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Trash2 />
                  )}
                  Remove
                </Button>
              }
            />
          ))}
        </ul>
      ) : (
        <PasskeysEmptyState />
      )}

      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add a passkey</DialogTitle>
            <DialogDescription>
              Confirm your password, then use this device’s fingerprint, face
              recognition, or security key.
            </DialogDescription>
          </DialogHeader>
          <form className="grid gap-4" onSubmit={addPasskey}>
            <Field label="Passkey name" htmlFor="passkey-name">
              <Input
                id="passkey-name"
                value={passkeyName}
                onChange={(event) => setPasskeyName(event.target.value)}
                placeholder="MacBook"
                className="h-10 bg-background/70"
                maxLength={80}
                autoFocus
              />
            </Field>
            <AccountUsernameField email={email} />
            <Field label="Current password" htmlFor="passkey-password">
              <Input
                id="passkey-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete="current-password"
                className="h-10 bg-background/70"
                required
              />
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => changeOpen(false)}
                disabled={pending !== null}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={pending !== null}>
                {pending === "add" ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <Fingerprint />
                )}
                Continue
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </SettingsPanel>
  )
}

function DisabledPasskeysPanel() {
  return (
    <SettingsPanel
      icon={<Fingerprint />}
      title="Passkeys"
      action={<AddPasskeyButton />}
    >
      <PasskeysEmptyState />
    </SettingsPanel>
  )
}

function AddPasskeyButton({ onClick }: { onClick?: () => void }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={onClick}>
      <Plus /> Add passkey
    </Button>
  )
}

function PasskeysEmptyState() {
  return (
    <SettingsEmptyState icon={<Fingerprint />}>
      <p>No passkeys</p>
    </SettingsEmptyState>
  )
}

function CliCredentialsPanel({ enabled }: { enabled: boolean }) {
  const queryClient = useQueryClient()
  const [pendingId, setPendingId] = React.useState<string | null>(null)
  const linked = useQuery({
    queryKey: queryKeys.linkedClis,
    enabled,
    queryFn: () => getCliCredentials(),
  })
  const active =
    linked.data?.credentials.filter((credential) => credential.active) ?? []

  async function unlink(credentialId: string) {
    setPendingId(credentialId)
    const result = await recoverPromise(
      async () => {
        await revokeCliCredential({ data: { credentialId } })
        await queryClient.invalidateQueries({ queryKey: queryKeys.linkedClis })
        return { error: null }
      },
      (cause) => ({ error: cause })
    )
    setPendingId(null)
    if (result.error) {
      showToast({
        message: authErrorMessage(result.error, "Could not unlink the CLI"),
        type: "error",
      })
      return
    }
    showToast({ message: "CLI unlinked.", type: "success" })
  }

  return (
    <SettingsPanel icon={<Terminal />} title="Linked CLIs">
      {!enabled ? (
        <SettingsEmptyState icon={<Terminal />}>
          <p>No CLIs linked</p>
        </SettingsEmptyState>
      ) : linked.isPending ? (
        <PanelLoading label="Loading CLIs" />
      ) : linked.isError ? (
        <PanelError
          message={authErrorMessage(linked.error, "Could not load linked CLIs")}
          onRetry={() => void linked.refetch()}
        />
      ) : active.length ? (
        <ul className="divide-y">
          {active.map((credential) => (
            <AccountListItem
              key={credential.id}
              icon={<Terminal />}
              title={<CliCredentialName name={credential.name} />}
              meta={`${credential.mode === "read_only" ? "Read-only" : "Full access"} · ${credential.lastUsedAt ? `Used ${formatRelative(credential.lastUsedAt)}` : "Never used"}`}
              action={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground hover:text-destructive"
                  disabled={pendingId !== null}
                  onClick={() => void unlink(credential.id)}
                >
                  {pendingId === credential.id ? (
                    <LoaderCircle className="animate-spin" />
                  ) : (
                    <Trash2 />
                  )}
                  Unlink
                </Button>
              }
            />
          ))}
        </ul>
      ) : (
        <SettingsEmptyState icon={<Terminal />}>
          <p>
            No CLIs linked. Run{" "}
            <code className="font-mono text-foreground">kiln login</code> to
            connect one.
          </p>
        </SettingsEmptyState>
      )}
    </SettingsPanel>
  )
}

function SessionsPanel({ enabled }: { enabled: boolean }) {
  const session = authClient.useSession()
  const queryClient = useQueryClient()
  const [pendingSessionId, setPendingSessionId] = React.useState<string | null>(
    null
  )
  const [logoutDialogOpen, setLogoutDialogOpen] = React.useState(false)
  const [loggingOut, setLoggingOut] = React.useState(false)
  const sessions = useQuery({
    queryKey: activeSessionsQueryKey,
    enabled,
    queryFn: () => getActiveSessions(),
  })
  const currentSessionId = session.data?.session.id

  const revokeSession = React.useCallback(
    async (activeSession: ActiveSession) => {
      const isCurrent = activeSession.id === currentSessionId
      setPendingSessionId(activeSession.id)
      const result = await recoverPromise(
        async () => {
          if (isCurrent) {
            // Other accounts signed in on this browser stay signed in.
            await signOutBrowserAccountSession({
              data: { sessionId: activeSession.id },
            })
          } else {
            await revokeActiveSession({
              data: { sessionId: activeSession.id },
            })
          }
          return { error: null }
        },
        (cause) => failedAuthResult(cause, "Could not revoke the session")
      )
      setPendingSessionId(null)
      const { error } = result
      if (error) {
        showToast({
          message: authErrorMessage(error, "Could not revoke the session"),
          type: "error",
        })
        return
      }
      if (isCurrent) {
        announceActiveAccount(null)
        clearAppearanceCache()
        window.location.assign("/")
        return
      }
      showToast({ message: "Session revoked.", type: "success" })
      await queryClient.invalidateQueries({ queryKey: activeSessionsQueryKey })
    },
    [currentSessionId, queryClient]
  )

  async function logoutEverywhere() {
    setLoggingOut(true)
    const revokeResult = await recoverPromise(
      async () => {
        await revokeAllSessions({ data: {} })
        return { error: null }
      },
      (cause) => failedAuthResult(cause, "Could not log out every session")
    )
    if (revokeResult.error) {
      setLoggingOut(false)
      setLogoutDialogOpen(false)
      showToast({
        message: authErrorMessage(
          revokeResult.error,
          "Could not log out every session"
        ),
        type: "error",
      })
      return
    }
    // This browser's other accounts stay signed in; one of them becomes active.
    await recoverPromise(
      () => resumeBrowserAccountSession(),
      () => null
    )
    announceActiveAccount(null)
    clearAppearanceCache()
    window.location.assign("/")
  }

  return (
    <SettingsPanel
      icon={<MonitorSmartphone />}
      title="Active sessions"
      action={
        <LogOutEverywhereButton
          onClick={() => setLogoutDialogOpen(true)}
          disabled={!sessions.data?.length}
        />
      }
    >
      {!enabled ? (
        <SettingsEmptyState icon={<MonitorSmartphone />}>
          <p>No active sessions</p>
        </SettingsEmptyState>
      ) : sessions.isPending ? (
        <PanelLoading label="Loading sessions" />
      ) : sessions.isError ? (
        <PanelError
          message={authErrorMessage(
            sessions.error,
            "Could not load active sessions"
          )}
          onRetry={() => void sessions.refetch()}
        />
      ) : sessions.data?.length ? (
        <ul className="divide-y">
          {sessions.data.map((activeSession) => (
            <SessionRow
              key={activeSession.id}
              activeSession={activeSession}
              current={activeSession.id === currentSessionId}
              pending={pendingSessionId === activeSession.id}
              disabled={pendingSessionId !== null || loggingOut}
              onRevoke={revokeSession}
            />
          ))}
        </ul>
      ) : (
        <SettingsEmptyState icon={<MonitorSmartphone />}>
          <p>No active sessions</p>
        </SettingsEmptyState>
      )}

      <Dialog open={logoutDialogOpen} onOpenChange={setLogoutDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Log out everywhere?</DialogTitle>
            <DialogDescription>
              Every active session, including this browser, will be revoked.
              You’ll need to sign in again on each device.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setLogoutDialogOpen(false)}
              disabled={loggingOut}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void logoutEverywhere()}
              disabled={loggingOut}
            >
              {loggingOut ? (
                <LoaderCircle className="animate-spin" />
              ) : (
                <LogOut />
              )}
              Log out all sessions
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPanel>
  )
}

const SessionRow = React.memo(function SessionRow({
  activeSession,
  current,
  pending,
  disabled,
  onRevoke,
}: {
  activeSession: ActiveSession
  current: boolean
  pending: boolean
  disabled: boolean
  onRevoke: (activeSession: ActiveSession) => void
}) {
  const device = describeUserAgent(activeSession.userAgent)
  const DeviceIcon = device.mobile ? Smartphone : Laptop

  return (
    <AccountListItem
      icon={<DeviceIcon />}
      title={`${device.browser} on ${device.platform}`}
      accessory={
        current ? <StatusPill tone="success">Current</StatusPill> : null
      }
      meta={
        <>
          {activeSession.ipAddress ? (
            <RedactedText label="IP address" value={activeSession.ipAddress} />
          ) : (
            "Unknown IP"
          )}
          {` · Signed in ${formatRelative(activeSession.createdAt)}`}
        </>
      }
      action={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground hover:text-destructive"
          aria-label={current ? "Sign out this session" : "Revoke this session"}
          disabled={disabled}
          onClick={() => onRevoke(activeSession)}
        >
          {pending ? (
            <LoaderCircle className="animate-spin" />
          ) : current ? (
            <LogOut />
          ) : (
            <Trash2 />
          )}
          {current ? "Sign out" : "Revoke"}
        </Button>
      }
    />
  )
})

function CliCredentialName({ name }: { name: string }) {
  const match = defaultCliNamePattern.exec(name)
  if (!match) return name
  return (
    <>
      <RedactedText label="hostname" value={match[1] ?? ""} /> {match[2]}
    </>
  )
}

function AccountListItem({
  accessory,
  action,
  icon,
  meta,
  title,
}: {
  accessory?: React.ReactNode
  action: React.ReactNode
  icon: React.ReactNode
  meta: React.ReactNode
  title: React.ReactNode
}) {
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span className="shrink-0 text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 text-sm font-medium break-words">
            {title}
          </span>
          {accessory}
        </div>
        <p className="type-meta mt-0.5 break-words text-muted-foreground">
          {meta}
        </p>
      </div>
      <div className="shrink-0">{action}</div>
    </li>
  )
}

function PanelLoading({ label }: { label: string }) {
  return (
    <div className="flex flex-1 items-center justify-center gap-2 px-4 py-8 text-xs text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" /> {label}
    </div>
  )
}

function PanelError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  return (
    <div className="flex-1 px-4 py-6 text-center">
      <p className="text-xs text-destructive">{message}</p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="mt-2"
        onClick={onRetry}
      >
        Try again
      </Button>
    </div>
  )
}

type StatusTone = "muted" | "success"

const statusPillClass: Record<StatusTone, string> = {
  muted: "border-border bg-background/50 text-muted-foreground",
  success:
    "border-emerald-500/25 bg-emerald-500/8 light:bg-emerald-500/16 text-emerald-500 light:text-emerald-700",
}

function StatusPill({
  children,
  tone,
}: {
  children: React.ReactNode
  tone: StatusTone
}) {
  return (
    <span
      className={cn(
        "type-technical-label inline-flex shrink-0 items-center border px-1.5 py-0.5 text-[0.6875rem]",
        statusPillClass[tone]
      )}
    >
      {children}
    </span>
  )
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor: string
  children: React.ReactNode
}) {
  return (
    <label className="grid gap-1.5" htmlFor={htmlFor}>
      <span className="type-label text-foreground">{label}</span>
      {children}
    </label>
  )
}

function failedAuthResult(cause: unknown, fallback: string) {
  return {
    data: null,
    error: { message: authErrorMessage(cause, fallback) },
  }
}

function authErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error !== "object" || error === null) return fallback
  const message = Reflect.get(error, "message")
  if (typeof message === "string" && message) return message
  const statusText = Reflect.get(error, "statusText")
  return typeof statusText === "string" && statusText ? statusText : fallback
}

function isSessionNotFresh(error: unknown): boolean {
  if (hasAuthErrorCode(error, "SESSION_NOT_FRESH")) return true
  if (typeof error !== "object" || error === null) return false
  return Reflect.get(error, "message") === "Session is not fresh"
}

function hasAuthErrorCode(error: unknown, expectedCode: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, "code") === expectedCode
  )
}

function validateNewPassword(
  password: string,
  confirmation: string
): string | null {
  if (password.length < 12)
    return "Use at least 12 characters for your password"
  if (password.length > 128)
    return "Use no more than 128 characters for your password"
  if (password !== confirmation) return "The passwords do not match"
  return null
}

function readTotpSecret(uri: string): string {
  const parsed = recoverUrl(uri)
  return parsed?.searchParams.get("secret") ?? ""
}

function recoverUrl(value: string): URL | null {
  if (!URL.canParse(value)) return null
  return new URL(value)
}

function formatRelative(value: Date | string | number): string {
  const elapsed = Date.now() - new Date(value).getTime()
  const minutes = Math.round(elapsed / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return relativeTimeFormatter.format(-minutes, "minute")
  const hours = Math.round(minutes / 60)
  if (hours < 24) return relativeTimeFormatter.format(-hours, "hour")
  const days = Math.round(hours / 24)
  if (days < 30) return relativeTimeFormatter.format(-days, "day")
  return `on ${accountDateFormatter.format(new Date(value))}`
}

function describeUserAgent(userAgent?: string | null): {
  browser: string
  mobile: boolean
  platform: string
} {
  const value = userAgent ?? ""
  const browser = /Edg\//u.test(value)
    ? "Edge"
    : /Firefox\//u.test(value)
      ? "Firefox"
      : /Chrome\//u.test(value)
        ? "Chrome"
        : /Safari\//u.test(value)
          ? "Safari"
          : "Unknown browser"
  const platform = /iPhone|iPad/u.test(value)
    ? "iOS"
    : /Android/u.test(value)
      ? "Android"
      : /Mac OS X|Macintosh/u.test(value)
        ? "macOS"
        : /Windows/u.test(value)
          ? "Windows"
          : /Linux/u.test(value)
            ? "Linux"
            : "Unknown device"
  return {
    browser,
    platform,
    mobile: /Mobile|Android|iPhone|iPad/u.test(value),
  }
}
