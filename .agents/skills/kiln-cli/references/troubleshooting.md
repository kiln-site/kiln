## Diagnose failures

Preserve the exact failing command, CLI version, active Hearth URL, instance
ID, error code, request ID when shown, detail, and message. Never include
the token. The CLI shows only words it or Hearth wrote for people, and for
a local failure the system error's code (such as `ENOENT` or `EISDIR`),
never a library's message, so it doesn't print a path, address, signed
link or what a file holds.

Use this sequence to isolate the layer:

1. Run `kiln whoami` to verify authentication, profile, access mode, and URL.
2. Run `kiln relays list` or `kiln list` to confirm the full target is still
   available.
3. Run `kiln files list <id> .` to test the normal CLI API and Relay.
4. For a text path, run `kiln files read <id> <path>` to test file reads.
5. Run the requested upload or download. Local transfers test SFTP bootstrap
   and transport; HTTPS sources test the authenticated Hearth-to-Relay control
   path and Relay egress policy.

Interpret the result narrowly:

- If a transfer is refused because the Relay's SFTP port is not published,
  Docker inspection proved that no host mapping exists. Publish the reported TCP port and retry.
- SFTP connection failures name the `host:port` tried and what to try.
  `sftp_unreachable` from behind the Relay's own router often means use its
  LAN address; `sftp_host_key_mismatch` means something other than the Relay
  may be answering. Without SFTP, `kiln files upload <id> <https-url>` and
  `kiln files read` still work.
- A loopback-only publication can work when the CLI runs on the Relay host. If
  the CLI runs elsewhere and the handshake times out, publish the port on a
  reachable host address; do not describe the loopback binding as universally
  unavailable or as proof of a firewall problem.
- A download whose remote file isn't there fails with `not_found`; retrying
  won't help.
- If list and read work but upload and download fail, focus on the SFTP
  bootstrap response, Relay SFTP reachability, authentication, or host-key
  verification. General file reads do not use the same transfer path.
- If a local SFTP upload works but an HTTPS upload fails, inspect the URL,
  redirect chain, public DNS resolution, Relay egress, remote HTTP status, and
  the Relay client's `instance.files.upload-url` action.
- If all file operations fail, check the profile URL, credential access,
  instance ID, Relay availability, and root-relative path first.
- If a root file is not found, retry the path without `/` or `/data/`.
- If an upload reports a local-file error, confirm the source exists and is one
  regular file. Directory uploads are not supported.
- If Hearth returns HTTP 500, treat it as a server-side defect. Correlate the
  request with application logs or traces when available; do not add
  proxy or routing workarounds without evidence that routing is the cause.
- Hearth's refusals carry one of these codes: `authentication_required`
  (exit 3), `forbidden` (exit 4: a permission, a read-only credential, or a
  wrong confirmation or password), `not_found`, `conflict` (its state doesn't
  allow it; retryable when it is only busy), `invalid_request` (a value it
  doesn't take, or a verb the instance's kind doesn't have),
  `rate_limited`, `relay_unavailable` (its Relay can't be reached),
  `relay_failed` (its Relay was reached but failed the request, exit 1),
  `creation_failed` (exit 1; the game server can only be deleted), and
  `unexpected_error`. Commands that wait add `instance_failed` (exit 1) and
  `timeout` (exit 6).
- If a console write reports `relay_unavailable`, use its request ID to
  correlate Relay logs; no activity entry means the Relay did not accept the
  command. A bare `http_502` or `http_504` has no Kiln error details: a
  proxy or CDN in front of Hearth answered it, and the request may not have
  reached Hearth.
- If a requested power stop returns `failed (desired stopped)`, run
  `kiln server info <id>` and read its `Reason`. If it reports an
  out-of-memory kill, the process may not have shut down gracefully. Increase
  the memory limit before the next start or use the server's console stop
  command.

When reporting completion, state the operation, instance, remote path, local path
when applicable, and observed result. Call out partial success and roadblocks
explicitly.
