# Domains and HTTPS

Route a hostname to an HTTP service on its container port.

## Connect DNS

For Cloudflare, open **Infrastructure → Domains → Connect Cloudflare**. Supply an API token scoped to the intended zones with Zone Read and DNS Edit. Check detected zones before saving. Mark a zone **vanity** and star the default to generate names for new Apps and game servers. Your own default takes priority over Kiln’s.

For another DNS provider, add the records Hearth shows for the hostname. Existing external records stay under your control.

## Route a website

In the App's **Network**, add `scores.example.com`. Choose the service and its listening port. Set it as primary to use it for `{{ self.url }}`.

```sh
kiln domains add '<app-id>' scores.example.com --port 3000 --primary
kiln domains check '<app-id>' scores.example.com
kiln domains list '<app-id>'
```

Check DNS, proxy mode and certificate separately. Visit the HTTPS URL. For a second service on `/api`, add a route with `--path /api --service api --port 8080`. Review prefix stripping and www redirects.

## Compression

Kiln’s Traefik compresses pages, scripts and data for faster loading. Turn it off for one route in its settings, or for every route with **Compression** on the **Network** page. On the command line, use `kiln domains update <app-id> scores.example.com --no-compress`. This needs Kiln’s own Traefik, v3.6 or later.

## Move a live site

With bundled Traefik, use `--defer-certificate` to stage the hostname. Switch DNS, check readiness, then run `kiln domains retry <app-id> scores.example.com` to request the certificate.

After a Relay address change, verify its advertised IP before `kiln domains sync <app-id>`. Sync updates managed records for this instance. Update external DNS yourself.
