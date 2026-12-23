import * as React from "react"

import { Input } from "@workspace/ui/components/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@workspace/ui/components/select"
import type { WebRouteWww } from "@workspace/contracts"

import { Field, Toggle } from "@/components/network/fields"
import { notALoginField } from "@/lib/not-a-login-field"

// What an HTTPS route adds to its address, in two rows that fill the
// dialog's width: the path with whether it's stripped, then the `www` name
// beside the switches. A `www` redirect is named by the way it runs.

export interface WebOptionValues {
  path: string
  stripPrefix: boolean
  httpsRedirect: boolean
  compress: boolean
  www: WebRouteWww
  proxied: boolean
  permanent: boolean
  preservePath: boolean
}

export const WebOptions = React.memo(function WebOptions({
  compresses,
  counterpart,
  hostname,
  proxyBlocked = null,
  redirectAddress,
  values,
  onChange,
}: {
  // Whether the proxy serving it compresses at all.
  compresses: boolean
  // Why its record can't go through Cloudflare; null when it can.
  proxyBlocked?: string | null
  // The hostname's `www` name, or the name without it; null until there's
  // a hostname that has one.
  counterpart: string | null
  hostname: string | null
  // The route it redirects to; null when it goes into the container.
  redirectAddress: string | null
  values: WebOptionValues
  onChange: (values: Partial<WebOptionValues>) => void
}) {
  const redirects = redirectAddress !== null
  const hasPath = values.path.trim() !== ""
  // A redirect sends its www name to the same place.
  const www = !counterpart
    ? "none"
    : redirects && values.www === "serve"
      ? "redirect"
      : values.www
  // Which way the redirect runs: toward whichever name the domain is.
  const direction = redirects
    ? "Redirect too"
    : hostname?.startsWith("www.")
      ? "non-www → www"
      : "www → non-www"
  const wwwField = (
    <Field label="www">
      <Select
        disabled={!counterpart}
        value={www}
        onValueChange={(value) =>
          onChange({
            www: value === "redirect" || value === "serve" ? value : "none",
          })
        }
      >
        <SelectTrigger aria-label="www" className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">Off</SelectItem>
          <SelectItem value="redirect">{direction}</SelectItem>
          {redirects ? null : <SelectItem value="serve">Both</SelectItem>}
        </SelectContent>
      </Select>
    </Field>
  )
  const cloudflare = (
    <Toggle
      checked={values.proxied}
      disabled={proxyBlocked !== null}
      label="Proxy through Cloudflare"
      title={proxyBlocked ?? undefined}
      onCheckedChange={(checked) => onChange({ proxied: checked })}
    />
  )

  const pathField = (
    <Field className="sm:col-span-2" label="Path">
      <Input
        autoCapitalize="none"
        {...notALoginField}
        className="font-mono"
        placeholder="/"
        spellCheck={false}
        value={values.path}
        onChange={(event) => onChange({ path: event.target.value })}
      />
    </Field>
  )

  if (redirects)
    return (
      <div className="grid items-end gap-x-3 gap-y-4 border-t border-border/60 pt-4 sm:grid-cols-2">
        {/* The part of the domain it redirects from. */}
        {pathField}
        <Field label="Kind">
          <Select
            value={values.permanent ? "permanent" : "temporary"}
            onValueChange={(value) =>
              onChange({ permanent: value === "permanent" })
            }
          >
            <SelectTrigger aria-label="Redirect kind" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="permanent">Permanent (301)</SelectItem>
              <SelectItem value="temporary">Temporary (302)</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        {wwwField}
        <Toggle
          checked={values.preservePath}
          label="Keep the path and query"
          onCheckedChange={(checked) => onChange({ preservePath: checked })}
        />
        {cloudflare}
      </div>
    )

  return (
    <div className="grid items-end gap-x-3 gap-y-4 border-t border-border/60 pt-4 sm:grid-cols-3">
      {pathField}
      <Toggle
        checked={values.stripPrefix}
        disabled={!hasPath}
        label="Strip the path"
        onCheckedChange={(checked) => onChange({ stripPrefix: checked })}
      />
      {wwwField}
      <Toggle
        checked={values.httpsRedirect}
        label="Redirect HTTP to HTTPS"
        onCheckedChange={(checked) => onChange({ httpsRedirect: checked })}
      />
      {cloudflare}
      {compresses ? (
        <Toggle
          checked={values.compress}
          label="Compression"
          onCheckedChange={(checked) => onChange({ compress: checked })}
        />
      ) : null}
    </div>
  )
})
