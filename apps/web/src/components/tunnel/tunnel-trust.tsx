import * as React from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Download, Info, Monitor, ShieldCheck, Smartphone } from "lucide-react"
import { tunnelTrustPaths } from "@workspace/contracts/tailscale"
import { Button, buttonVariants } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@workspace/ui/components/dialog"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@workspace/ui/components/popover"
import { Tabs } from "@workspace/ui/components/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
import { approveTunnelHttps } from "@/server/tunnels"
import { useSetTunnels, type TunnelOverview } from "./tunnel-data"
import { InfoCopyValue } from "@/components/info-page"
import { tunnelRootQueryOptions } from "@/lib/query-options"

const devices = [
  { value: "desktop", label: "Desktop", icon: Monitor },
  { value: "apple", label: "iPhone / iPad", icon: Smartphone },
  { value: "android", label: "Android", icon: Smartphone },
] as const

// Called only on open, after hydration. iPadOS can request desktop sites.
function currentDevice() {
  if (typeof navigator === "undefined") return "desktop"
  if (/Android/i.test(navigator.userAgent)) return "android"
  if (
    /iPhone|iPod|iPad/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  )
    return "apple"
  return "desktop"
}

type Root = { id: string; fingerprint: string; certificate: string }

function downloads(tunnelId: string, root: Root) {
  const paths = tunnelTrustPaths(tunnelId)
  return {
    desktop: {
      label: "Desktop certificate",
      href:
        "data:application/x-pem-file;charset=utf-8," +
        encodeURIComponent(root.certificate),
      download: "kiln-" + root.id + ".pem",
    },
    apple: { label: "Apple profile", href: paths.apple },
    android: { label: "Android certificate", href: paths.android },
  }
}

export function TunnelTrustRail({ tunnel }: { tunnel: TunnelOverview }) {
  const { id } = tunnel
  const root = useQuery(tunnelRootQueryOptions(id))
  if (tunnel.cleanup || tunnel.httpsApproved === null) return null
  if (!tunnel.httpsApproved)
    return (
      <section className="mt-6 grid gap-2">
        <h3 className="type-technical-label text-muted-foreground">
          Private HTTPS
        </h3>
        {tunnel.access.configure ? (
          <ApproveHttps tunnel={tunnel} />
        ) : (
          <p className="text-xs text-muted-foreground">
            Ask an administrator to approve this tunnel’s TLDs for private
            HTTPS.
          </p>
        )}
      </section>
    )
  if (
    !root.data &&
    !root.isError &&
    !tunnel.bindings.some((binding) => binding.httpsPort)
  )
    return null
  return (
    <section className="mt-6">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="type-technical-label text-muted-foreground">
          Private HTTPS
        </h3>
        <TunnelTrustGuide id={id} compact />
      </div>
      {root.data ? (
        <div className="grid gap-1.5">
          {Object.values(downloads(id, root.data)).map(({ label, ...link }) => (
            <a
              key={label}
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                className: "justify-between",
              })}
              {...link}
            >
              {label}
              <Download className="size-3.5 text-muted-foreground" />
            </a>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          {root.isPending
            ? "Checking certificate…"
            : root.isError
              ? "Couldn’t load the certificate."
              : "Connect an App over private HTTPS to create the Hearth certificate."}
        </p>
      )}
    </section>
  )
}

function ApproveHttps({ tunnel }: { tunnel: TunnelOverview }) {
  const setTunnels = useSetTunnels()
  const [review, setReview] = React.useState<string[] | null>(null)
  const approve = useMutation({
    mutationFn: (domains: string[]) =>
      approveTunnelHttps({ data: { id: tunnel.id, domains } }),
    onSuccess: setTunnels,
  })
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          approve.reset()
          setReview(tunnel.domains)
        }}
      >
        Approve private HTTPS
      </Button>
      {review && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !approve.isPending) setReview(null)
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                Approve private HTTPS for {tunnel.name}?
              </DialogTitle>
              <DialogDescription>
                This tunnel can request certificates under these TLDs that every
                device trusting this Hearth will accept. Only approve names
                reserved for this tunnel.
              </DialogDescription>
            </DialogHeader>
            <ul className="grid gap-1 font-mono text-sm break-all">
              {review.map((domain) => (
                <li key={domain}>.{domain}</li>
              ))}
            </ul>
            {approve.error && (
              <p role="alert" className="text-sm text-destructive">
                {approve.error.message}
              </p>
            )}
            <DialogFooter>
              <Button
                variant="ghost"
                disabled={approve.isPending}
                onClick={() => setReview(null)}
              >
                Cancel
              </Button>
              <Button
                disabled={approve.isPending}
                onClick={() => approve.mutate(review)}
              >
                Approve private HTTPS
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

export function TunnelTrustGuide({
  id,
  compact = false,
}: {
  id?: string
  compact?: boolean
}) {
  const [open, setOpen] = React.useState(false)
  const trigger = compact ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <DialogTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Private HTTPS setup"
            />
          }
        >
          <Info />
        </DialogTrigger>
      </TooltipTrigger>
      <TooltipContent>Set up private HTTPS</TooltipContent>
    </Tooltip>
  ) : (
    <DialogTrigger
      render={
        <Button type="button" variant="outline" aria-label="Device setup" />
      }
    >
      <ShieldCheck />
      <span className="hidden sm:inline">Device setup</span>
    </DialogTrigger>
  )
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {trigger}
      <DialogContent className="gap-4">
        <DialogHeader className="flex-row items-center">
          <DialogTitle>Set up private HTTPS</DialogTitle>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label="About certificate trust"
              >
                <Info />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              aria-label="About certificate trust"
              collisionPadding={16}
              className="max-w-[calc(100vw-2rem)] text-sm"
            >
              This Hearth can certify any HTTPS site. Confirm the fingerprint
              with your admin before installing.
            </PopoverContent>
          </Popover>
        </DialogHeader>
        {open &&
          (id ? (
            <Setup id={id} />
          ) : (
            <p className="text-sm">
              Create or join a tunnel, then connect an App over private HTTPS.
            </p>
          ))}
      </DialogContent>
    </Dialog>
  )
}

function Setup({ id }: { id: string }) {
  const root = useQuery(tunnelRootQueryOptions(id))
  if (root.isPending) return <p role="status">Checking certificate…</p>
  if (root.isError)
    return (
      <Button variant="outline" onClick={() => void root.refetch()}>
        Retry loading certificate
      </Button>
    )
  if (!root.data)
    return (
      <p className="text-sm">
        Add a private HTTPS route in your App’s Network tab to create the
        certificate.
      </p>
    )
  const files = downloads(id, root.data)
  const name = "Kiln Hearth " + root.data.id
  return (
    <>
      <Tabs.Root defaultValue={currentDevice()} className="grid min-w-0">
        <Tabs.List
          aria-label="Device"
          className="flex border-b border-border/70"
        >
          {devices.map(({ value, label, icon: Icon }) => (
            <Tabs.Tab
              key={value}
              value={value}
              className="type-control-sm -mb-px flex flex-1 items-center justify-center gap-1.5 border-b-2 border-transparent py-2 whitespace-nowrap text-muted-foreground hover:text-foreground aria-selected:border-primary aria-selected:text-foreground"
            >
              <Icon className="hidden size-4 sm:block" />
              {label}
            </Tabs.Tab>
          ))}
        </Tabs.List>
        {/* Stack the panels so the tallest walkthrough sets the height at any width. */}
        {devices.map(({ value }) => {
          const { label, ...link } = files[value]
          return (
            <Tabs.Panel
              key={value}
              value={value}
              keepMounted
              hidden={false}
              className="col-start-1 row-start-2 grid min-w-0 grid-rows-[1fr_auto] gap-4 pt-4 text-sm [&[inert]]:invisible"
            >
              <ol className="grid list-decimal content-start gap-2 pl-5 marker:text-muted-foreground">
                <li>
                  Connect to Tailscale with DNS and subnet routes enabled.
                </li>
                {value === "apple" ? (
                  <>
                    <li>
                      In Safari, download the profile and tap{" "}
                      <strong>Allow</strong>.
                    </li>
                    <li>
                      Open{" "}
                      <strong>Settings → Profile Downloaded → Install</strong>.
                    </li>
                    <li>
                      In{" "}
                      <strong>
                        General → About → Certificate Trust Settings
                      </strong>
                      , enable full trust for {name}.
                    </li>
                  </>
                ) : value === "android" ? (
                  <>
                    <li>Download the certificate.</li>
                    <li>
                      In Settings, search for{" "}
                      <strong>Install a certificate</strong>.
                    </li>
                    <li>
                      Choose <strong>CA certificate</strong> and select the .crt
                      file in Downloads.
                    </li>
                  </>
                ) : (
                  <>
                    <li>
                      Sign in to Hearth with the Kiln CLI, then run
                      <div className="mt-2 border bg-background/60 px-3 py-2">
                        <InfoCopyValue
                          value="kiln tunnel trust"
                          label="setup command"
                        />
                      </div>
                    </li>
                    <li>
                      Or download the certificate and add it to your trusted
                      roots for HTTPS.
                    </li>
                  </>
                )}
              </ol>
              <a
                className={buttonVariants({
                  variant: value === "desktop" ? "outline" : "default",
                })}
                {...link}
              >
                <Download />
                Download {value === "desktop" ? "desktop certificate" : label}
              </a>
            </Tabs.Panel>
          )
        })}
      </Tabs.Root>
      <InfoCopyValue
        className="justify-self-center text-xs text-muted-foreground"
        label="SHA-256 fingerprint"
        display="Copy fingerprint"
        mono={false}
        value={root.data.fingerprint}
      />
    </>
  )
}
