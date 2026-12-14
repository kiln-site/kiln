---
name: kiln-cli
description: Use the Kiln CLI to deploy GitHub Apps to Hearth, write kiln.yaml, manage game servers, databases, tunnels and Relays, and troubleshoot Kiln commands, files, backups, logs, domains, ports and volumes.
---

# Kiln CLI

Use the installed `kiln` command for the user's requested operations. Check
`kiln --version` and `kiln whoami` first. Confirm the target with the user
if ambiguous. If signed out, use `kiln login` only when authorized. Check
specific syntax with `kiln help <command>`. Never dump the environment or
print credentials, even when troubleshooting.

`kiln about` lists the source and documentation for this executable.
`kiln skill show apps` prints its offline App guide. Prefer bundled guidance
if these local files are from another release. Read only the relevant guide.

Check a local installation with `kiln skill status`. Run `kiln skill install`
to add the bundled skill to a project or `kiln skill update` to refresh a
managed copy. Use `--global` for a user installation and `--dry-run` to preview
writes. Never overwrite local edits or unmanaged copies.

## Task guides

Read any guide offline with `kiln skill show <topic>`. Use the filename
without `.md` as the topic, for example `kiln skill show networking`.

- [Preflight, Account and resource permissions, Update the CLI](references/setup.md)
- [Resolve an instance, Inspect an instance, Change any instance, Wait for or watch an instance, Groups](references/instances.md)
- [Relays and activity](references/relays.md)
- [Volumes, Mounts](references/storage.md)
- [Move to another Relay](references/moves.md)
- [Create a game server, Bricks and startup settings](references/servers.md)
- [Find a Brick](references/bricks.md)
- [Create an App, Change an App's settings](references/apps.md)
- [Create a database, Database connections, Importing a dump, Running SQL](references/databases.md)
- [Backups](references/backups.md)
- [Remote path rules, Files](references/files.md)
- [Logs and console](references/logs.md)
- [Domains, Ports](references/networking.md)
- [Diagnose failures](references/troubleshooting.md)

## Commands

Use full 12-character IDs from `kiln list` or `kiln relays list`. For scripts,
use `--json` and check the exit code before parsing stdout. Errors are JSON
on stderr. Keep the two streams separate.

Plural commands list and create (`kiln relays list`, `kiln apps create`);
singular ones act on one by its ID (`kiln relay info <relay-id>`,
`kiln app env list <id>`). `kiln info <id>` shows any game server, App,
database or tunnel. A verb typed under the wrong one, or a guessed verb
(`get`, `show`, `inspect`, `describe`, `status`), is a usage error naming
the command meant: `kiln relays get` says ``Did you mean `kiln relay info
<relay-id>`?``. No such guess is an alias: run the command it names.

## Safety and credentials

- Treat creating or deleting instances, moves to another Relay, renames, limits, deploys, Brick or
  startup changes, adding, changing or removing ports, syncing DNS, adding,
  removing, changing or starring domains, connecting or disconnecting a database, power actions,
  console commands, SQL run with `kiln database query --write`, file writes,
  uploads, and backup restores or deletions
  as remote mutations. Verify an ambiguous
  target or destination before running them. An explicit user request
  naming the instance, action, and path is sufficient authorization.
  Deleting an instance additionally requires its exact name through
  `--confirm` and the account password, as deleting in Hearth does, and
  deleting it without a final backup (`--no-backup`) needs the user to have
  asked for exactly that. Never type, store, or echo a user's password yourself: let them enter
  it at the prompt, or pipe it from where they keep it with
  `--password-stdin`.
- Never print, copy, or commit a Kiln token. Prefer saved profiles. Use
  `KILN_TOKEN` or `--token` only when the user deliberately provides an
  ephemeral credential, and keep it out of reported command output.
- A saved profile's credential goes only to the Hearth it was saved for.
  `--url` or `KILN_URL` naming another scheme, host or port gets no token
  from the profile: the command asks nothing and exits 3
  (`authentication_required`) unless `--token` or `KILN_TOKEN` is given for
  it. The CLI never follows a redirect from Hearth; it answers `http_3xx`
  and names where it points, without its query. Use that address instead.
- Interactive login stores credentials in macOS Keychain or Windows Credential
  Manager. Existing plaintext profiles migrate when their saved credential is
  next used; explicit tokens bypass migration, and login or logout can replace
  or remove a legacy profile directly. A failed native migration leaves the
  plaintext credential pending so later use can retry. Headless or unsupported
  systems fall back to the owner-only config file and report that fallback
  during login.
- Do not inspect the saved config file unless authentication or profile
  resolution itself is being debugged. If inspection is necessary, redact the
  complete token value.
- Do not silently switch a command between production Kiln and a self-hosted
  Hearth URL. Confirm the active target with `kiln whoami`.
- Interrupting the CLI closes local HTTP and SFTP work, but it does not roll
  back a mutation that Hearth or a Relay already accepted. After interrupting
  a power, console, file-write, or other mutation, read the affected resource
  before deciding whether to retry. A refusal that says part of a command
  already took effect (such as limits changed before a startup change was
  refused) means only the rest needs retrying.
