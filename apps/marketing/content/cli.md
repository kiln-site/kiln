# Install the CLI

Control Hearth from a terminal or script.

## Install

Run the installer on Linux or macOS.

```sh
curl -fsSL https://kiln.site/install | sh -s -- --cli
```

With Node.js 20+, use `npm install --global kiln-cli`. The first run downloads a native binary. [Releases](https://github.com/kiln-site/kiln/releases) also include Windows downloads.

## Sign in

Replace the URL with your Hearth. Approve the link in your browser. Choose read-only for inspection.

```sh
kiln --version
kiln about
kiln login https://hearth.example.com
kiln whoami
kiln list
```

## Use profiles

```sh
kiln profile add staging https://staging.example.com
kiln profile list
kiln whoami --profile staging
```

`kiln profile use staging` switches the default. Check the account before making changes. `kiln logout` can revoke the link.

## Find help

Run `kiln apps create --help` for installed flags, `kiln skill show apps` for an offline guide or browse the [command map](/commands).
