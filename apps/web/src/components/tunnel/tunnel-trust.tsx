import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import { Download, Info, Monitor, ShieldCheck, Smartphone } from "lucide-react"
import { tunnelTrustPaths } from "@workspace/contracts"
import { Button, buttonVariants } from "@workspace/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@workspace/ui/components/dialog"
import { Tabs } from "@workspace/ui/components/tabs"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"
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

export function TunnelTrustRail({ id }: { id: string }) {
  const root = useQuery(tunnelRootQueryOptions(id))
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
        <DialogHeader>
          <DialogTitle>Set up private HTTPS</DialogTitle>
          <DialogDescription>
            Trust this Hearth once on each device. New tunnels and private
            domains work with the same certificate.
          </DialogDescription>
        </DialogHeader>
        {open &&
          (id ? (
            <Setup id={id} />
          ) : (
            <p className="text-sm">
              Create a tunnel or ask for access to one, then connect an App over
              private HTTPS.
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
        In an App’s Network tab, add a tunnel route with Private HTTPS only
        enabled. Come back here to download the certificate.
      </p>
    )
  const files = downloads(id, root.data)
  const name = "Kiln Hearth " + root.data.id
  return (
    <>
      <Tabs.Root defaultValue={currentDevice()} className="min-w-0">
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
        {devices.map(({ value }) => {
          const { label, ...link } = files[value]
          return (
            <Tabs.Panel
              key={value}
              value={value}
              className="grid min-w-0 gap-4 pt-4 text-sm [&[hidden]]:hidden"
            >
              <ol className="grid list-decimal gap-2 pl-5 marker:text-muted-foreground">
                <li>
                  Connect to the tunnel’s tailnet with Tailscale. Allow its DNS
                  and subnet routes.
                </li>
                {value === "apple" ? (
                  <>
                    <li>
                      Open this page in Safari. Download the Apple profile and
                      tap <strong>Allow</strong>.
                    </li>
                    <li>
                      In Settings, tap <strong>Profile Downloaded</strong>, then{" "}
                      <strong>Install</strong>.
                    </li>
                    <li>
                      Go to{" "}
                      <strong>
                        General → About → Certificate Trust Settings
                      </strong>
                      . Enable full trust for {name}.
                    </li>
                  </>
                ) : value === "android" ? (
                  <>
                    <li>
                      Download the Android certificate. Keep the .crt file in
                      Downloads.
                    </li>
                    <li>
                      In Settings, search for{" "}
                      <strong>Install a certificate</strong>. Choose{" "}
                      <strong>CA certificate</strong> and select the file.
                    </li>
                    <li>
                      Open the private HTTPS address in Chrome. Some apps ignore
                      user certificates.
                    </li>
                  </>
                ) : (
                  <>
                    <li>
                      Sign in to this Hearth with the Kiln CLI and run
                      <div className="mt-2 border bg-background/60 px-3 py-2">
                        <InfoCopyValue
                          value="kiln tunnel trust"
                          label="setup command"
                        />
                      </div>
                    </li>
                    <li>
                      Check the fingerprint below before approving. Without the
                      CLI, import the desktop certificate into your trusted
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
      <div className="grid min-w-0 gap-2 border-t pt-3 text-xs text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <span>{name}</span>
          <InfoCopyValue
            label="SHA-256 fingerprint"
            value={root.data.fingerprint}
            display="SHA-256"
          />
        </div>
        <code className="break-all select-all">{root.data.fingerprint}</code>
        <p>
          Verify the fingerprint with your administrator. Only install if you
          trust this Hearth operator to certify any HTTPS site.
        </p>
      </div>
    </>
  )
}
