import { LogOut } from "lucide-react"
import { Button } from "@workspace/ui/components/button"

/**
 * Ends every one of a person's sessions: Log out everywhere in their own
 * settings, and on their dialog on Kiln's Users page.
 */
export function LogOutEverywhereButton({
  disabled,
  onClick,
}: {
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <Button
      type="button"
      variant="destructive"
      size="sm"
      disabled={disabled}
      onClick={onClick}
    >
      <LogOut /> Log out everywhere
    </Button>
  )
}
