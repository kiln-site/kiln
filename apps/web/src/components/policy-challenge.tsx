import { authClient } from "@/lib/auth-client"
import { AccountUsernameField } from "./account-username-field"
import { createRoot } from "react-dom/client"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogDescription,
  DialogTitle,
  DialogFooter,
} from "@workspace/ui/components/dialog"

function ChallengeUsername() {
  const { data } = authClient.useSession()
  return data?.user.email ? (
    <AccountUsernameField email={data.user.email} />
  ) : null
}

export function requestProof(twoFactor: boolean) {
  return new Promise<string | null>((resolve) => {
    const node = document.createElement("div")
    document.body.append(node)
    const root = createRoot(node)
    const finish = (proof: string | null) => {
      root.unmount()
      node.remove()
      resolve(proof)
    }
    const label = twoFactor ? "Two-factor code" : "Account password"
    root.render(
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) finish(null)
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Confirm this change</DialogTitle>
            <DialogDescription>
              A security policy requires verification before you continue.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              finish(String(new FormData(event.currentTarget).get("proof")))
            }}
          >
            <label className="grid gap-2 text-sm">
              {label}
              {!twoFactor && <ChallengeUsername />}
              <Input
                name="proof"
                type={twoFactor ? "text" : "password"}
                autoComplete={twoFactor ? "one-time-code" : "current-password"}
                required
                maxLength={128}
              />
            </label>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => finish(null)}
              >
                Cancel
              </Button>
              <Button type="submit">Confirm</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    )
  })
}
