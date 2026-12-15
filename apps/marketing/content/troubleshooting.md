# Troubleshooting

Check the target, current state and most recent operation before retrying.

## Missing instance

Run `kiln whoami`, `kiln list` and `kiln relays list`. Verify the profile, full ID, kind and permissions. A hidden resource can look absent.

## Relay offline

Check the node can reach `KILN_URL`. For a direct route, verify DNS, TLS and the proxy destination. A redirect to a login page interrupts pairing. For Cloudflare 525 or 526, inspect the origin handshake and certificate. Generate a new command for an expired join.

## Live tools disconnected

Check the Relay address and TLS from your browser. Console and usage can fall back to Hearth if a direct connection fails. With the Hearth proxy, file transfers also go through Hearth. Check permissions separately if access is denied.

## App unavailable

Check the commit, build and runtime logs. Confirm the service listens on `0.0.0.0` at the route's container port. Verify DNS and TLS separately. An old revision can still answer.

## Transfer failed

Test a directory listing. For game SFTP, check the advertised host, port and NAT from the client. Stop on a host-key mismatch and verify identity. App and volume downloads go through Hearth.

## CLI exit codes

| Code | Next check |
| --- | --- |
| 1 | Read the refusal and check current state. |
| 2 | Check arguments with `--help`. |
| 3 | Verify the profile and sign-in origin. |
| 4 | Check permissions, link scope and confirmations. |
| 5 | Check network, proxy and Relay connectivity. |
| 6 or 130 | Inspect remote work after a timeout or interruption. |

When requesting help, include the version, error code, request ID and redacted message. Omit tokens, private URLs and credentials.
