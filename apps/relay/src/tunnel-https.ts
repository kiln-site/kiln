import { createHash, X509Certificate } from "node:crypto"
import {
  appTailscaleMember,
  tunnelNameSchema,
  type TunnelBinding,
} from "@workspace/contracts"

// Separate proxy per service. Its only upstream is a stable service alias
// on that App's network, resolved anew as deployments replace containers.
export function tunnelProxyConfig(
  binding: TunnelBinding,
  alias: string,
  names: string[],
  chains: string[]
) {
  const port = binding.httpsPort
  if (
    !appTailscaleMember(binding.memberId) ||
    !port ||
    !/^[a-z0-9_.-]+$/iu.test(alias)
  )
    throw new Error("Expected an App service for private HTTPS")
  const remaining = new Set(names)
  const sites = chains.map((chain, index) => {
    const certificate = new X509Certificate(chain)
    const hosts = names.filter((name) =>
      certificate.checkHost(name, { wildcards: false })
    )
    if (
      !hosts.length ||
      hosts.some(
        (name) =>
          tunnelNameSchema.parse(name) !== name || !remaining.delete(name)
      )
    )
      throw new Error("Tunnel certificate does not match the private names")
    return { hosts, index, expiresAt: Date.parse(certificate.validTo) }
  })
  if (!sites.length || remaining.size)
    throw new Error("Missing tunnel certificate for a private name")
  const configuration = `worker_processes 1;
pid /tmp/nginx.pid;
error_log /dev/stderr warn;
events { worker_connections 1024; }
http {
  access_log off;
  server_names_hash_bucket_size 512;
  resolver 127.0.0.11 ipv6=off valid=5s;
  map $http_upgrade $connection_upgrade { default upgrade; '' close; }
  server {
    listen 443 ssl default_server;
    ssl_reject_handshake on;
    return 421;
  }
  ${sites
    .map(
      ({ hosts, index }) => `server {
    listen 443 ssl;
    server_name ${hosts.join(" ")};
    ssl_certificate /private/chain-${index}.pem;
    ssl_certificate_key /private/key-${index}.pem;
    client_max_body_size 0;
    location / {
      set $backend "${alias}:${port}";
      proxy_pass http://$backend;
      proxy_http_version 1.1;
      proxy_read_timeout 1h;
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-Host $host;
      proxy_set_header X-Forwarded-Proto https;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header Upgrade $http_upgrade;
      proxy_set_header Connection $connection_upgrade;
    }
  }`
    )
    .join("\n")}
}
`
  // A DNS write for another service needn't restart this proxy. Keep its
  // certificate until the renewal window, unless names or issuer changed.
  const fingerprint = createHash("sha256")
    .update(configuration)
    .update(binding.address)
    .update(
      chains
        .map((chain) =>
          chain.split("-----END CERTIFICATE-----").slice(1).join("").trim()
        )
        .join("\n")
    )
    .digest("hex")
  return {
    configuration,
    fingerprint,
    expiresAt: Math.min(...sites.map((site) => site.expiresAt)),
  }
}
