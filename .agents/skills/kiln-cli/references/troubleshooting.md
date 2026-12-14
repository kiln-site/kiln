# Diagnose failures

Record the version, intended Hearth, safe command shape, target ID, error
code, request ID and redacted message. Strip tokens, signed URLs, command
arguments containing secrets and private data. Check partial results first.

| Exit | Check |
| --- | --- |
| 1 | Read the specific refusal. Check state, visibility, ownership and conflicting operations. |
| 2 | Check command help, argument order, full IDs, paths and flag combinations. |
| 3 | Check the profile and target origin. Reauthorize only when requested. |
| 4 | Check account access, read-only link, permissions and required confirmations. |
| 5 | Check connectivity, proxy, Relay availability and transfer path. |
| 6 | A wait timed out. Inspect ongoing work before taking action. |
| 130 | Local interruption. Verify the remote state before retrying. |

- Missing resource: verify `kiln whoami`, `kiln list` or `kiln relays list`
  and the expected kind. A hidden resource can look absent.
- App unavailable: check the deployed revision, [logs](logs.md), service
  health, bind address, container port and [route](networking.md). Check
  DNS and TLS separately. An old revision may still answer.
- Control failures: distinguish a Relay that cannot be reached from one
  that rejected the operation. A proxy error can obscure whether an action
  ran. Correlate [activity](relays.md) and logs before retrying.
- Transfer failures: test a permitted directory listing first. For game
  server SFTP check the advertised host, published port, NAT and routing
  from the client. A loopback binding serves local clients only. On host-key
  mismatch stop and verify identity. For a URL upload check Relay egress.
  App and volume downloads use Hearth. See [files](files.md).
- If a command or field is missing, check `kiln --version`, command help and
  [channel availability](setup.md). Report unsupported actions honestly.
