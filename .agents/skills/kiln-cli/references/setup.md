# Setup and access

## Install and update

Install only when requested. With Node.js 20+ use `npm install --global kiln-cli`.
The npm bootstrap fetches a native binary on first use, so check the actual
version with `kiln --version`. On Linux and macOS the standalone installer is
`curl -fsSL https://kiln.site/install | sh -s -- --cli`. Use `--skill` instead for just the
project skill, or `--cli --skill` for both. Add `--global` for a user-wide
skill. With neither `--cli` nor `--skill`, the default is a platform install. See [releases](https://github.com/kiln-site/kiln/releases)
for standalone downloads including Windows.

`kiln update` updates only the CLI, keeping its release channel. A newer Hearth
can produce an update hint without changing command success. If the newest
nightly binary isn't ready, check the version actually installed. A channel
mismatch may require installing a matching release.

`kiln skill show` and `kiln about` work offline on releases with bundled guides.
Use `kiln skill status`, `kiln skill install` and `kiln skill update` in the
project root, or add `--global` for your home directory. Preview writes with
`--dry-run`. Preserve edited copies. An unmanaged skill came from another
installer: keep using it, or with the user's consent remove that copy with it
(`npx skills remove kiln-cli --global` for skills.sh) and install with Kiln.
Restart the agent session to load changes.

## Choose a Hearth

`kiln profile list` shows saved profiles. Use `--profile <name>` for one
command or `kiln profile use <name>` to switch persistently. Verify the
URL, account and access with `kiln whoami`. A new login may use a build
default, so supply the intended Hearth URL when setting up a self-hosted site.

```sh
kiln profile add staging https://hearth.example.com
kiln whoami --profile staging
kiln login https://hearth.example.com --profile staging --email me@example.com
```

Use `profile add` for a new profile or `login` to reauthorize an existing one.
Only initiate login with authorization. The browser user chooses the account.
`kiln logout` and `kiln profile remove <name>` can revoke credentials.

Interactive sign-in offers [private HTTPS setup](networking.md#private-https-for-apps)
once per device for all tunnels on that Hearth. Only trust an operator you
would allow to certify any HTTPS site. Decline to leave trust unchanged.
Run `kiln tunnel trust` later to review the root. Signing out leaves installed roots
in the device store.

For isolated automation use `KILN_CONFIG` and, when supplied for that purpose,
`KILN_URL` and `KILN_TOKEN`. A profile credential is bound to its saved origin.
Check scheme, host and port on an authentication error or redirect. Never
forward a token to a different host to work around it.

## Permissions and output

A full-access link still respects account, Relay and resource permissions.
A read-only link cannot mutate resources or run SQL. Check invitations,
assigned presets and inherited access before concluding a resource is absent.

With `--json`, parse successful replies on stdout and errors on stderr.
`watch` and `logs --follow` stream events. Login can emit a private sign-in
challenge on stderr. Help and version print text. Preserve `error.code`,
`requestId` and any safe hint. See [troubleshooting](troubleshooting.md).

For phones, use `kiln tunnel trust --links` and share the Hearth
link and fingerprint. The user installs the root on their device. See
[private HTTPS](networking.md#private-https-for-apps).
