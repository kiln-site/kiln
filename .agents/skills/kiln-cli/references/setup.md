## Preflight

Start with the smallest useful checks:

```sh
command -v kiln
kiln --version
kiln whoami
```

If the binary is missing, report that before suggesting installation. On Linux
and macOS, `curl -fsSL https://kiln.site/install | sh -s -- --cli` installs the
newest stable CLI (the newest nightly until the first stable release; add
`--nightly` for nightlies) into `/usr/local/bin` as root, else `~/.local/bin`,
after checking GitHub's SHA-256 digest and the binary's version. GitHub
releases include standalone archives for Linux/macOS (x64 and ARM64) and Windows
(x64). Extract `kiln` or `kiln.exe` onto `PATH` for an installation without Node.js
or Bun. The npm package is a small Node.js bootstrap that fetches the newest complete nightly binary from the distribution's GitHub releases
on first use, verifying its SHA-256 digest, size, and version. Later launches use
the local binary without a network check. It works with lifecycle scripts disabled.
GitHub must be reachable on first use and the package directory writable.
For a fresh installation, `KILN_CLI_CHANNEL=stable` selects stable and
`KILN_CLI_VERSION=<exact-version-without-v>` pins the initial binary. These settings
only apply before the first download. npm's version identifies the bootstrap,
not the native CLI. `kiln update` works for both installation methods.
macOS binaries are not notarized: download with `curl`, or run
`xattr -d com.apple.quarantine kiln` after extracting a browser download.
If authentication is missing, use the appropriate login flow:

```sh
kiln login
kiln login https://hearth.example.com --profile staging --name workstation
kiln login --email me@example.com
```

`kiln login` uses an explicit URL, `KILN_URL`, the selected saved profile, then
the active profile's URL (for a profile not saved yet), then the
distribution's default URL, and opens a browser when run in a terminal. The
browser page lists every account signed in on that browser and links the CLI
as the one chosen there, without switching the browser's own account.
`--email` names the account to choose first; it is only a hint, and the CLI
says which account it signed in as. Official builds
default to `https://kiln.site`; forks without a default require a panel URL. Add `--no-open` when the environment cannot launch one. Do not start a
new login when an authenticated profile already targets the requested Hearth.
`kiln logout` tries to revoke the credential, then removes both the saved
profile and its system credential even if revoking failed. If native credential
deletion fails, the CLI reports a warning after removing the profile.
Logging out of the active profile leaves no other profile active: until
`kiln profile use <name>` or `--profile <name>` names a saved one, or
`kiln login` signs in again, a command says the profile isn't saved and lists
the saved ones (exit 3). The same answer comes for `--profile` naming a
profile that isn't saved; pick a listed one rather than signing in again.

Profiles are one signed-in account each, managed with `kiln profile`:

```sh
kiln profile list                          # * marks the active profile
kiln profile use work                      # the profile every command uses
kiln profile add work --email me@work.com  # sign in as a new profile, and use it
kiln profile add play https://other.example.com
kiln profile remove work                   # sign out and forget it
```

`profile add` signs in exactly as `kiln login --profile <name>` does (same
flags: `--email`, `--name`, `--no-open`) but refuses a name already saved
(`profile_exists`, exit 2); sign in to an existing profile again with
`kiln login --profile <name>`. Its URL defaults to the active profile's
Hearth. `profile remove` signs out as `kiln logout` does, but always revokes the profile's own saved credential, never `KILN_TOKEN`'s. A new
profile's name is 1–32 letters, digits, dots, dashes or underscores.
`profile list --json` answers `{ activeProfile, profiles: [{ name, url,
account: { email, name } | null, active }] }`; `account` is null for a
profile saved before profiles recorded it.

Use `--profile <name>` on any command to select a saved profile, or `--url` and
`--token` to target a Hearth directly. `KILN_URL`, `KILN_TOKEN`, and
`KILN_CONFIG` support isolated automation, but prefer the user's existing
authenticated profile for interactive work.

Use `kiln help <command>`, `--help` or `-h` for usage. Global flags can
come first. For example, `kiln --profile work help database query` shows
the same help as `kiln database query --help`.

`--version` or `-v` prints the version. `--completions <shell>` prints a shell
completion script. `--limit` caps the rows: logs 1–5000 (default 2000, the
most a Relay keeps of a console), activity 1–2000 (default 100, the most
Hearth reads from each Relay), backups 1–1000 (default 50).

`--json`, on any command, prints exactly one JSON document on stdout, the CLI
API's answer, and nothing else; `logs --follow --json` prints one JSON event
per line. Errors then go to stderr as one JSON object,
`{"error":{"code","message","retryable","requestId"?,"detail"?}}`; with
several command-line errors it is the first, the rest in its `detail`. A
command prints no progress with `--json`. `login --json` is the one
exception, since signing in can't finish without them: it prints the
sign-in URL and code as one JSON line on stderr, `{"signIn":{"url","code"}}`,
before any error line. `--json` doesn't apply to help or `--version`, which
print text. Prefer `--json` when a script or agent reads the output.

The exit code says how a command ended: 0 ok, 1 failed (Hearth refused, as
`not_found` or `conflict`), 2 a usage error (refused before any request, such
as a malformed ID or path, or a value the CLI API's request doesn't take,
which the message names by its field: `source.branch` for `--branch`), 3
not authenticated, 4 forbidden, 5 Hearth (or a Relay's SFTP) unreachable or
not answering in time, 6 a wait timed out, 130 interrupted. A request that timed
out may still be taking effect: read the instance before retrying a change.
An answer that isn't Hearth's, such as a proxy's error page, is
`http_<status>`, retryable for 502, 503 and 504. Hearth's CLI API itself never
answers 502 or 504, which a CDN in front of it would replace with its own page.

## Account and resource permissions

CLI credentials retain the account's current resource permissions, including
linked presets and inherited Relay assignments. New invitations grant nothing
until accepted. A user must be verified and enabled to run resource commands.
Disabling an account pauses authority without deleting the saved CLI credential;
re-enabling resumes it if the credential is still valid. Explicit logout,
revocation, and expiration still invalidate credentials.

Power commands check the specific action. File writes, deletion, and chmod use
separate permissions; write includes read. Changing only resource limits
(`--memory`, `--cpu`, `--disk`) requires `instance.limits.write`; it does not
require configuration-write permission.
Use `--no-start` on a stopped server when no power permission is granted;
reconfiguring a running server requires the corresponding stop/restart permission.
Changing a Brick or non-resource startup variables requires
`instance.configuration.write`. Resource limits require
`instance.limits.write`; changes affecting both require both permissions.
Creating a backup in a user-owned destination
also requires `backup.download`, because it exports the backup contents. A read-only CLI credential never gains write
access from a more permissive preset.

## Update the CLI

Update the locally installed CLI with:

```sh
kiln update
```

This downloads a native binary from the distribution's build-time GitHub
repository, preserving the installed stable/nightly channel. It verifies the
asset's SHA-256 digest, size, and version before replacing the executable. It never
invokes a package manager and does not require authentication. The installation
directory must be writable. It updates only the CLI, not Hearth, Relays, or servers.

npm users can also reinstall through their package manager. `kiln --version` is
the executable version; npm's package metadata is unchanged by a GitHub update.
On a terminal it shows a line per step on stderr (checking, downloading with
progress, verifying, installing), checked off as each finishes and crossed out
where it failed; `--json` and redirected output show none. `NO_COLOR` drops
the marks' color.

A version difference never blocks a command. When a release build of Hearth
reports a newer version, the CLI prints one hint on stderr for that command.
Run `kiln update` if the channels match. If one is stable and the other
nightly, install the CLI matching Hearth's release. Local commands have
no Hearth response to check.

Successful `--json` output stays clean, including streams. Errors can carry
a version hint in `error.hint` when the request or response looks incompatible.
The original error and exit code still apply. Check what took effect before
retrying a change.

A Kiln release goes out before its CLI binaries are built. When the newest
nightly has no binary for this platform, `kiln update` installs the newest
nightly that has one and warns which was passed over (`missing` in `--json`);
when no newer nightly has one, or the latest stable release has none, it fails
with `cli_update_unavailable`. Both say
whether that release's build is still running (retry in a few minutes) or
failed (a later release will include it), with a link to the build. Other
codes: `cli_update_check_failed` (GitHub's release list could not be read,
including its rate limit), `cli_update_download_failed`, `cli_update_running`
(another update holds the lock), and `cli_update_failed` (verification or the
installation directory). Failed updates preserve the current executable.
Windows retains the previous running executable as `.old` until a later update.
