# Security policy

## Report a vulnerability

Please report it privately, not in a public issue, pull request, or Discord.

**[Report a vulnerability on GitHub](https://github.com/kiln-site/kiln/security/advisories/new)**

Only you and Kiln's maintainers can see the report. If you can't use GitHub,
email **contact@kiln.site** with "Security" in the subject.

Include what you can of:

- What an attacker can do, and what access they need first
- Steps to reproduce it, or a proof of concept
- The affected part (Hearth, Relay, CLI, Bricks, or kiln.site) and its version
- How Kiln is set up, if that matters: installer or Compose, reverse proxy,
  tunnel

Remove passwords, tokens, and other people's data from logs and screenshots.

## What happens next

We'll confirm we received the report, tell you whether we can reproduce it, and
keep you updated in the same thread. Once a fix is released we publish an
advisory, and credit you unless you'd rather we didn't. Please keep the details
private until then.

Kiln doesn't have a bug bounty.

## Supported versions

Only the latest release is supported. Fixes ship in a new release and are never
backported, so [update Kiln](docs/versioning-and-updates.md) to get them. Until
the first stable release, the latest release is the newest nightly.

## Scope

Everything in this repository, the images and CLI built from it, and kiln.site.

Examples of what we want to hear about:

- Signing in as someone else, or doing something your
  [permissions](docs/access-control.md) or CLI link don't allow
- Reaching a Relay's host, or another instance, from inside a game server, App,
  or database
- Reading secrets, backups, or files you shouldn't be able to
- Tampering with Kiln's releases or updates

These are expected, and aren't vulnerabilities on their own:

- Someone granted `relay.terminal` having root on that Relay's host. See
  [Host access](docs/relay-runtime.md#host-access)
- The Relay controlling Docker on its host
- Platform administrators having access to everything

Known CVEs in third-party images you run belong with the image's maintainers.
Report one in Kiln's own dependencies or images if it can be exploited through
Kiln.

## Testing

Test on an installation you own. Don't access other people's data or
installations, or run denial-of-service tests against kiln.site.
