import { cn } from "@workspace/ui/lib/utils"

import { CopyButton } from "~/components/copy-button"
import { track } from "~/lib/analytics"
import { installCommand, type InstallFlag } from "~/lib/site-origin"
import { useSiteConfig } from "~/lib/use-site-config"

// Counts a copied command in the site's cookieless analytics, if loaded.
function trackCopy(command: string) {
  track("Copy install command", {
    page: window.location.pathname,
    command: command.endsWith("--skill")
      ? "skill"
      : command.endsWith("--cli")
        ? "cli"
        : "install",
  })
}

/** Install Kiln, its CLI or the agent skill from this site's `/install`. */
export function useInstallCommand(flag?: InstallFlag): string {
  const { installSiteUrl } = useSiteConfig()
  return installCommand(installSiteUrl, flag)
}

/** A shell prompt line with the command and a button that copies it. */
export function InstallCommand({
  className,
  command,
}: {
  className?: string
  command: string
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-3 font-mono text-[0.8125rem] leading-7",
        className
      )}
    >
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap">
        <span aria-hidden="true" className="text-primary-ink select-none">
          ${" "}
        </span>
        {command}
      </code>
      <CopyButton
        text={command}
        label="Copy command"
        onCopy={() => trackCopy(command)}
      />
    </div>
  )
}
