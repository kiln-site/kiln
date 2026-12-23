#!/bin/sh
# Installs Kiln on this machine, and Docker first when it's missing.
#
#   curl -fsSL https://kiln.site/install | sh
#   curl -fsSL https://kiln.site/install | sh -s -- --node
#   curl -fsSL https://kiln.site/install | sh -s -- --node --join '<link>'
#   curl -fsSL https://kiln.site/install | sh -s -- --cli
#   curl -fsSL https://kiln.site/install | sh -s -- --skill
#
# kiln.site serves this file at /install (apps/marketing/src/routes/install.ts),
# so it's live once the marketing site deploys from main.
#
# It starts one Relay in platform mode, which installs Hearth, its MySQL
# database, and its cache, pairs with that Hearth, and keeps them running.
# With --node it starts a plain Relay instead, to add this machine to an
# existing Kiln, behind its own Traefik on ports 80 and 443 when they're
# free; with the --join link from Hearth's Add Relay dialog, that Relay
# connects to Hearth by itself. Run it again to see an installation's
# status. With --cli it installs only the kiln command, on Linux or macOS,
# and needs no Docker. With --restore it puts Kiln back from a platform
# backup: on a new machine, or under the Relay that served it on this one,
# keeping that Relay's data, Apps and routes.
#
# The terminal shows one line per step. Everything each step ran and printed
# goes to the install log (~/kiln-install.log), for when something fails.
#
# It sends install stats, as it goes, to the site that served it
# (kiln.site for Kiln's own): the step it reached and how long it took, the
# OS and architecture, which options were chosen, a random ID for the run,
# and the installation's generated ID once Kiln has one; never names,
# addresses, or paths. --no-telemetry, DO_NOT_TRACK=1, KILN_TELEMETRY=0 or
# OTEL_SDK_DISABLED=true sends none, and starts the Relay with
# DO_NOT_TRACK=1 so Kiln sends none either. KILN_TELEMETRY_URL sends them
# elsewhere. This file as it is in the repository names no site, so a copy
# not served by a Kiln site sends nothing without KILN_TELEMETRY_URL.
#
# See docs/self-hosting.md in https://github.com/kiln-site/kiln.
set -eu

# Everything runs from main, called on the last line: `sh` reads a piped
# script as it arrives, and a download cut off partway would otherwise run
# the part that arrived. The body isn't indented, to keep the help text's.
main() {

image_prefix="ghcr.io/kiln-site"
repository="kiln-site/kiln"
# The commit kiln.site serves this from, filled in as it serves it.
script_version="dev"
# Where install stats go: the serving site's /api/telemetry/install, filled
# in as it serves this. Empty here, so a copy from anywhere else sends none.
telemetry_site_url=""
# 1 sends install stats; 0 with --no-telemetry.
telemetry=1
channel="latest"
container="kiln-relay"
volume="kiln-relay-data"
mode="platform"
url=""
port="3000"
relay_host=""
join=""
game_host=""
image=""
hearth_image=""
namespace=""
bind_address=""
sftp_port="2022"
sftp_given=0
# The one host address SFTP is published on, from --sftp-port or taken from a
# Relay Kiln moves under; empty for every address.
sftp_bind=""
sftp_bind_given=0
# Empty for --sftp-port none, or when a Relay Kiln moves under didn't
# publish SFTP, so this doesn't.
sftp_publish=1
assume_yes=0
install_docker_allowed=1
asked=0
cli=0
skill=0
skill_global=0
cli_work=""
stored=""
proxy=""
# "check" has Kiln look for a public route once the Relay is added.
public_route=""
# Whether this install may have the Relay connect to Kiln itself by default.
connects_itself=1
# A platform backup to restore Kiln from, instead of installing it new.
restore=""
# 1 mounts the host's filesystem in the Relay, for its Files page; empty with
# --no-host-files.
host_files=1
# The volume the Relay's data is in, when it isn't the default: an existing
# Relay's, to keep its data.
data_volume=""
# Settings for the Relay's container from --env, one NAME=VALUE a line. Only
# ever in this shell and the settings file, never on a command line or in the
# log, since they're often secrets.
settings=""
# Set when Kiln moves under a Relay already on this machine: its data volume
# exists, and the Relay that ran on it, if its container is still here.
move=0
old_relay=""
recovery_code=""
settings_dir=""
settings_file=""
setting_names=""
taken=""

usage() {
  cat <<'EOF'
Usage: curl -fsSL https://kiln.site/install | sh -s -- [options]

  --url URL          Where people will open Kiln, such as
                     https://kiln.example.com (default: https://<this
                     machine's public IP>)
  --proxy MODE       What serves Kiln over HTTPS: traefik (started on
                     ports 80 and 443), coolify (Coolify's proxy), or none
                     (default: coolify on a Coolify server, else traefik).
                     Moving Kiln under this machine's Relay, only traefik
                     serves its App domains, and coolify must be asked for.
                     With --node: traefik, none for the Relay's own
                     HTTPS on port 4100, or hearth to open no ports and
                     connect to Kiln instead (default: traefik when 80 and
                     443 are free)
  --port PORT        Host port Kiln also listens on, without HTTPS
                     (default: 3000)
  --game-host HOST   Address players connect to game servers at
                     (default: the host in --url)
  --nightly          Install the newest nightly instead of the newest
                     stable release
  --image IMAGE      Relay image to run (overrides --nightly)
  --hearth-image IMAGE
                     Hearth image to install, such as a local build
  --bind ADDRESS     Host address Kiln listens on (default: all)
  --sftp-port PORT   Host port for SFTP (default: 2022). ADDRESS:PORT
                     publishes it on that one address, such as
                     127.0.0.1:2022, and none doesn't publish it
  --namespace NAME   Prefix for every container, volume, and network, to run
                     beside another Kiln on the same machine
  --node             Add this machine to an existing Kiln: start only a
                     Relay and print the invitation to pair it with
  --relay-host HOST  With --node: the address Kiln reaches this Relay at
                     (default: this machine's public IP)
  --join LINK        Join the Kiln whose Add Relay dialog gave this link,
                     instead of printing an invitation (implies --node)
  --restore FILE     Restore Kiln from a platform backup (.kiln) instead of
                     installing it new: on a machine without Kiln, or on the
                     one whose Relay served it, to move Kiln under that
                     Relay (see --data-volume). Asks for the recovery code,
                     or reads it from KILN_RECOVERY_CODE; moving under a
                     Relay asks only if the Relay's own key doesn't open the
                     backup. Its address, port and the rest are chosen as
                     when installing. If it fails, run it again
  --data-volume NAME The volume that holds the Relay's data (default:
                     kiln-relay-data). With --restore, an existing Relay's,
                     to move Kiln under that Relay with its Apps, databases
                     and routes. Without it, --restore offers the volume of
                     the one stopped Relay it finds here
  --env NAME=VALUE   A setting for the Relay's container, such as
  --env NAME         RESEND_API_KEY, which it passes on to Hearth. NAME
                     alone takes the value from this script's environment,
                     which keeps a secret out of the process list. Repeat
                     for each. With --restore, it wins over the backup's
  --skill            Install the coding agent skill in the current project
                     (Linux or macOS). Add --cli to keep the CLI too
  --global           With --skill, install for your user instead of this project
  --cli              Install the kiln command-line tool, to manage
                     Kiln from this computer (Linux or macOS). With
                     --nightly, the newest nightly; with --url, it shows
                     how to sign in to that Kiln
  --no-host-files    Don't mount this machine's filesystem in the Relay.
                     Its Files page then can't browse or edit the host's
                     files until someone mounts them from Hearth
  --skip-docker-install
                     Don't install Docker if it's missing; stop instead
  --no-telemetry     Don't send install stats, and start the
                     Relay with DO_NOT_TRACK=1 so Kiln sends none either
                     (DO_NOT_TRACK=1, KILN_TELEMETRY=0 and
                     OTEL_SDK_DISABLED=true do the same)
  -y, --yes          Don't ask; use the defaults for anything not given,
                     and install Docker if it's missing
  -h, --help         Show this help

The install log is ~/kiln-install.log, or KILN_INSTALL_LOG.
KILN_ACME_CA_SERVER sets another ACME directory, such as Let's Encrypt's
staging one, for testing.
EOF
}

# Whether --env gave a setting $1.
has_setting() {
  printf '%s\n' "$settings" | grep -q "^$1="
}

# Adds setting $1 with value $2, replacing one of that name.
add_setting() {
  settings=$(printf '%s\n' "$settings" | grep -v "^$1=" || true)
  settings="${settings:+$settings
}$1=$2"
}

# One --env: NAME=VALUE, or NAME with its value from this environment.
add_flag_setting() {
  name=${1%%=*}
  case "$name" in
    "" | [0-9]* | *[!A-Za-z0-9_]*)
      printf 'kiln: --env takes NAME=VALUE or NAME, not "%s".\n' "$name" >&2
      exit 1
      ;;
    KILN_RELAY_MODE | KILN_RELAY_CONTAINER | KILN_URL | KILN_PLATFORM_HEARTH_PORT | \
      KILN_PLATFORM_PROXY | KILN_RELAY_ACME_CA_SERVER | KILN_PLATFORM_HEARTH_BIND | \
      KILN_PLATFORM_HEARTH_IMAGE | KILN_RELAY_RESOURCE_NAMESPACE | KILN_RELAY_GAME_HOST | \
      KILN_RELAY_HOST | KILN_RELAY_PROXY | KILN_RELAY_PUBLIC_ROUTE | KILN_RELAY_JOIN)
      printf 'kiln: the installer sets %s itself. Use its own option instead (see --help).\n' "$name" >&2
      exit 1
      ;;
  esac
  case "$1" in
    *=*) value=${1#*=} ;;
    *)
      eval "is_set=\${$name+set}"
      [ -n "$is_set" ] || {
        printf 'kiln: --env %s takes its value from the environment, and %s isn'"'"'t set. Export it first, or under sudo pass it on with sudo --preserve-env=%s.\n' "$name" "$name" "$name" >&2
        exit 1
      }
      eval "value=\${$name}"
      ;;
  esac
  case "$value" in
    *"
"*)
      printf 'kiln: %s has a line break, which the Relay'"'"'s container can'"'"'t be given.\n' "$name" >&2
      exit 1
      ;;
  esac
  add_setting "$name" "$value"
}

# One word as a shell reads it back: quoted unless it's plainly one word.
shell_word() {
  case "$1" in
    "" | *[!A-Za-z0-9_./:=@%+,-]*) printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")" ;;
    *) printf '%s' "$1" ;;
  esac
}

# The options as given, to show the command again with one added. An --env
# value, often a secret, stands as <value>, and the --join link, which
# carries the join secret, as <join link>: this lands in ssh, CI and
# cloud-init logs.
options_given=""
previous=""
for word in "$@"; do
  if [ "$previous" = "--env" ]; then
    case "$word" in *=*) word="${word%%=*}=<value>" ;; esac
  elif [ "$previous" = "--join" ]; then
    word="<join link>"
  fi
  options_given="$options_given $(shell_word "$word")"
  previous=$word
done

while [ "$#" -gt 0 ]; do
  case "$1" in
    --url) url="${2:?--url needs a value}"; shift 2 ;;
    --proxy) proxy="${2:?--proxy needs a value}"; shift 2 ;;
    --port) port="${2:?--port needs a value}"; shift 2 ;;
    --game-host) game_host="${2:?--game-host needs a value}"; shift 2 ;;
    --relay-host) relay_host="${2:?--relay-host needs a value}"; shift 2 ;;
    --join) join="${2:?--join needs a value}"; mode="node"; shift 2 ;;
    --image) image="${2:?--image needs a value}"; shift 2 ;;
    --hearth-image) hearth_image="${2:?--hearth-image needs a value}"; shift 2 ;;
    --bind) bind_address="${2:?--bind needs a value}"; shift 2 ;;
    --sftp-port) sftp_port="${2:?--sftp-port needs a value}"; sftp_given=1; shift 2 ;;
    --namespace) namespace="${2:?--namespace needs a value}"; shift 2 ;;
    --nightly) channel="latest-nightly"; shift ;;
    --node) mode="node"; shift ;;
    --restore) restore="${2:?--restore needs a value}"; shift 2 ;;
    --data-volume) data_volume="${2:?--data-volume needs a value}"; shift 2 ;;
    --env) add_flag_setting "${2:?--env needs a value}"; shift 2 ;;
    --cli) cli=1; shift ;;
    --skill) skill=1; shift ;;
    --global) skill_global=1; shift ;;
    --no-host-files) host_files=""; shift ;;
    --skip-docker-install) install_docker_allowed=0; shift ;;
    --no-telemetry) telemetry=0; shift ;;
    -y | --yes) assume_yes=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; printf 'kiln: unknown option %s\n' "$1" >&2; exit 1 ;;
  esac
done

if [ "$skill_global" -eq 1 ] && [ "$skill" -eq 0 ]; then
  printf 'kiln: --global requires --skill.\n' >&2
  exit 1
fi
if [ "$cli" -eq 1 ] || [ "$skill" -eq 1 ]; then
  if [ "$mode" = "node" ] || [ -n "$restore" ]; then
    printf 'kiln: install the CLI or skill separately from --node, --join or --restore.\n' >&2
    exit 1
  fi
  if [ "$cli" -eq 1 ]; then mode="cli"; else mode="skill"; fi
fi

if [ -n "$restore" ]; then
  [ "$mode" = "platform" ] || {
    printf 'kiln: --restore restores Kiln itself; add a Relay without it.\n' >&2
    exit 1
  }
  [ -f "$restore" ] || {
    printf 'kiln: there is no backup at %s.\n' "$restore" >&2
    exit 1
  }
  # Docker mounts it by its full path.
  restore="$(cd "$(dirname "$restore")" && pwd)/$(basename "$restore")"
fi

# The link from Hearth's Add Relay dialog: its address, then #kj1. and a
# code. The Relay checks it fully; this only catches a wrong paste early.
if [ -n "$join" ]; then
  case "$join" in
    http://*'#kj1.'* | https://*'#kj1.'*) ;;
    *)
      printf 'kiln: "%s" isn'"'"'t a join link.\n' "$join" >&2
      printf 'Copy the whole command from Add Relay in Hearth; it includes the link.\n' >&2
      exit 1
      ;;
  esac
fi

# An address before the port publishes SFTP on that one address, and none
# leaves it unpublished.
case "$sftp_port" in
  none)
    sftp_publish=""
    sftp_port=2022
    ;;
  *:*)
    sftp_bind=${sftp_port%:*}
    sftp_port=${sftp_port##*:}
    sftp_bind_given=1
    ;;
esac
case "$sftp_port" in
  "" | *[!0-9]*)
    printf 'kiln: --sftp-port takes a port, an address and a port such as 127.0.0.1:2022, or none.\n' >&2
    exit 1
    ;;
esac

[ -n "$image" ] || image="$image_prefix/relay:$channel"
prefix="${namespace:+$namespace-}"
container="$prefix$container"
volume="$prefix$volume"
[ -z "$data_volume" ] || volume=$data_volume
hearth="${prefix}kiln-hearth"
database="${prefix}kiln-hearth-mysql"

# ------------------------------------------------------------- the screen

# Spinners, colors, and redrawn lines only on a terminal; plain lines
# otherwise, such as when the output is saved to a file.
fancy=0
[ -t 1 ] && [ "${TERM:-dumb}" != "dumb" ] && fancy=1
unicode=0
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in *UTF-8* | *utf8* | *UTF8*) unicode=1 ;; esac

if [ "$fancy" -eq 1 ]; then
  clear_line=$(printf '\r\033[K')
  reset=$(printf '\033[0m')
  bold=$(printf '\033[1m')
  dim=$(printf '\033[2m')
  red=$(printf '\033[31m')
  green=$(printf '\033[32m')
  orange=$(printf '\033[38;5;208m')
else
  clear_line="" reset="" bold="" dim="" red="" green="" orange=""
fi
if [ "$unicode" -eq 1 ]; then
  tick="✓" cross="✗" arrow="→" bar_full="█" bar_empty="░"
  spinner="⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"
else
  tick="ok" cross="x" arrow="->" bar_full="#" bar_empty="-"
  spinner="| / - \\"
fi

say() { printf '%s\n' "$*"; }

logo() {
  if [ "$unicode" -eq 1 ]; then
    printf '\n'
    printf '%s       ▆▆▆▆▆▆▆▆%s\n' "$orange" "$reset"
    printf '%s        ▆▆▆▆▆▆%s\n' "$orange" "$reset"
    printf '%s    ▅▅▅▅▅▅▅▅▅▅▅▅▅▅%s\n' "$orange" "$reset"
    printf '%s    █▆▆▆▆▆█████▃▃█%s\n' "$orange" "$reset"
    printf '%s    ▅▅▅▅▅▅▅▅▅▅▅▅▅▅%s     %sKiln%s\n' "$orange" "$reset" "$bold" "$reset"
    printf '%s    █▆▆▆▆▆█████▃▃█%s     %s%s%s\n' "$orange" "$reset" "$dim" "$1" "$reset"
    printf '%s    ▅▅▅▅▅▅▅▅▅▅▅▅▅▅%s\n' "$orange" "$reset"
    printf '%s    █▆▆▆▆▆█████▃▃█%s\n' "$orange" "$reset"
    printf '%s  ▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇▇%s\n\n' "$orange" "$reset"
  else
    printf '\nKiln - %s\n\n' "$1"
  fi
}

now() { date +%s; }
started_at=$(now)

duration() {
  seconds=$1
  if [ "$seconds" -ge 60 ]; then
    printf '%dm %02ds' $((seconds / 60)) $((seconds % 60))
  else
    printf '%ds' "$seconds"
  fi
}

# ---------------------------------------------------------------- the log

# Readable only by this user, since a failed step adds the Relay's own logs.
# A log someone else owns, or a link to one, gives way to a new file: even
# root's chmod wouldn't keep its owner out.
log_file="${KILN_INSTALL_LOG:-${HOME:-/tmp}/kiln-install.log}"
owned_by_me() {
  # shellcheck disable=SC2012 # one path, and only its owner's uid
  [ "$(ls -ldn -- "$1" 2>/dev/null | awk '{print $3}')" = "$(id -u)" ]
}
if [ -L "$log_file" ] || { [ -e "$log_file" ] && ! owned_by_me "$log_file"; } ||
  ! (umask 077 && : >>"$log_file") 2>/dev/null || ! chmod 600 "$log_file" 2>/dev/null; then
  log_file=$(mktemp "${TMPDIR:-/tmp}/kiln-install.XXXXXX") || {
    printf 'kiln: there is nowhere to write the install log\n' >&2
    exit 1
  }
fi
log() { printf '%s\n' "$*" >>"$log_file"; }
{
  printf '\n========== Kiln install, %s ==========\n' "$(date -u '+%Y-%m-%d %H:%M:%S UTC')"
  printf 'user: %s (uid %s)\n' "$(id -un 2>/dev/null || echo '?')" "$(id -u)"
  printf 'system: %s\n' "$(uname -a)"
  [ -r /etc/os-release ] && sed -n 's/^PRETTY_NAME=//p' /etc/os-release | tr -d '"' | sed 's/^/os: /'
  printf 'mode: %s, image: %s\n' "$mode" "$image"
} >>"$log_file"

# Stops with a short reason, the last lines it logged, and where the rest is.
fail() {
  log "kiln: $*"
  printf '\n  %s%s %s%s\n' "$red" "$cross" "$*" "$reset" >&2
  printf '\n  %sThe full install log is %s%s\n\n' "$dim" "$log_file" "$reset" >&2
  exit 1
}

# ------------------------------------------------------------ install stats

# Events about how the install goes, so Kiln can see where
# installs fail: fixed names, counts, and random IDs only, never anything
# typed in, found on the machine, or read from its network. Each is sent in
# the background and may fail silently; the install never waits on one.
# They go only to the site that served this, or to KILN_TELEMETRY_URL. Any
# opt-out also starts the Relay with DO_NOT_TRACK=1, so that Kiln sends
# none either.
telemetry_url=""
telemetry_value() {
  printf '%s' "$1" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]'
}
case "$(telemetry_value "${DO_NOT_TRACK:-}")" in
  "" | 0 | false) ;;
  *) telemetry=0 ;;
esac
case "$(telemetry_value "${KILN_TELEMETRY:-}")" in
  0 | false | no | off) telemetry=0 ;;
esac
case "$(telemetry_value "${OTEL_SDK_DISABLED:-}")" in
  true | 1 | yes | on | y) telemetry=0 ;;
esac
# `--env DO_NOT_TRACK=1` for each Relay this starts, when stats are off.
do_not_track=""
[ "$telemetry" -eq 1 ] || do_not_track="DO_NOT_TRACK=1"
if [ "$telemetry" -eq 1 ]; then
  telemetry_url=${KILN_TELEMETRY_URL:-$telemetry_site_url}
fi
case "$telemetry_url" in http://* | https://*) ;; *) telemetry_url="" ;; esac
command -v curl >/dev/null 2>&1 || telemetry_url=""
telemetry_run=$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n' || true)
case "$telemetry_run" in *[!0-9a-f]* | "") telemetry_url="" ;; esac
[ "${#telemetry_run}" -eq 32 ] || telemetry_url=""
case "$script_version" in *[!0-9a-f]* | "") script_version="dev" ;; esac
[ "${#script_version}" -eq 12 ] || script_version="dev"
case "$(uname -s)" in
  Linux) telemetry_os=linux ;;
  Darwin) telemetry_os=darwin ;;
  *) telemetry_os=other ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) telemetry_arch=x64 ;;
  aarch64 | arm64) telemetry_arch=arm64 ;;
  arm*) telemetry_arch=arm ;;
  *) telemetry_arch=other ;;
esac
telemetry_started=0
# The step running, or the last one; preflight before the first.
telemetry_step="preflight"
installation_id=""
# 1 once Kiln is installed, so an event without the installation's ID reads
# it from Hearth's container, in the background with the event.
installation_id_lookup=0
rerun=0
docker_installed=0
docker_started=0

# The name install stats know a step by, from the line it shows.
telemetry_step_for() {
  case "$1" in
    "Installing Docker") telemetry_step="docker-install" ;;
    "Starting Docker") telemetry_step="docker-start" ;;
    "Checking Docker") telemetry_step="docker-check" ;;
    "Downloading Kiln") telemetry_step="download" ;;
    "Restarting the Relay") telemetry_step="relay-refresh" ;;
    "Switching to"*) telemetry_step="relay-switch" ;;
    "Starting the Relay" | "Starting Kiln's Relay") telemetry_step="relay-start" ;;
    "Turning on HTTPS") telemetry_step="https" ;;
    "Reaching Hearth") telemetry_step="join-reach" ;;
    "Waiting for confirmation") telemetry_step="join-confirm" ;;
    "Restoring the backup") telemetry_step="restore" ;;
    "Reading Hearth's settings") telemetry_step="hearth-settings" ;;
    "Setting up the database") telemetry_step="database" ;;
    "Starting Kiln") telemetry_step="hearth" ;;
    "Finding the newest CLI") telemetry_step="cli-find" ;;
    "Downloading the CLI") telemetry_step="cli-download" ;;
    "Installing the CLI") telemetry_step="cli-install" ;;
    *) telemetry_step="other" ;;
  esac
}

# The options chosen, and what the install had to do, as a JSON list.
telemetry_options() {
  telemetry_list=""
  [ "$skill" -eq 0 ] || telemetry_list="$telemetry_list skill"
  [ -z "$join" ] || telemetry_list="$telemetry_list join"
  [ -z "$restore" ] || telemetry_list="$telemetry_list restore"
  [ "$rerun" -eq 0 ] || telemetry_list="$telemetry_list rerun"
  [ "$channel" = "latest" ] || telemetry_list="$telemetry_list nightly"
  [ "$image" = "$image_prefix/relay:$channel" ] && [ -z "$hearth_image" ] ||
    telemetry_list="$telemetry_list custom-image"
  [ -z "$namespace" ] || telemetry_list="$telemetry_list namespace"
  [ -n "$host_files" ] || telemetry_list="$telemetry_list no-host-files"
  [ "$assume_yes" -eq 0 ] || telemetry_list="$telemetry_list yes"
  [ "$docker_installed" -eq 0 ] || telemetry_list="$telemetry_list docker-installed"
  [ "$docker_started" -eq 0 ] || telemetry_list="$telemetry_list docker-started"
  [ "${https_ok:-1}" -eq 1 ] || telemetry_list="$telemetry_list https-pending"
  case "$proxy" in
    traefik | coolify | none | hearth) telemetry_list="$telemetry_list proxy-$proxy" ;;
  esac
  telemetry_json=""
  for telemetry_word in $telemetry_list; do
    telemetry_json="$telemetry_json${telemetry_json:+,}\"$telemetry_word\""
  done
  printf '%s' "$telemetry_json"
}

# Whether $1 is an installation ID Kiln generated: a random UUID, as Hearth
# and the Relay make them. One an operator chose may name a host or a
# customer, so it's never sent.
generated_id() {
  case "$1" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) return 0 ;;
  esac
  return 1
}

# The installation's ID from the label on Hearth's container. Only ever run
# in the background, by report; never asks for a password.
installation_label() {
  case "$docker_cmd" in
    sudo*) sudo -n docker inspect --format '{{index .Config.Labels "io.kiln.installation"}}' "$hearth" ;;
    *) docker inspect --format '{{index .Config.Labels "io.kiln.installation"}}' "$hearth" ;;
  esac
}

# Sends event $1 for step $2 (or none) that took $3 milliseconds, in the
# background, so the install never waits on it, even to read the
# installation's ID. Everything in it is one of a fixed set of words, a
# number, or an ID checked above, so it's always valid JSON. The install log
# keeps a copy of each.
report() {
  [ -n "$telemetry_url" ] || return 0
  telemetry_body="{\"event\":\"$1\",${2:+\"step\":\"$2\",}\"run\":\"$telemetry_run\",\"version\":\"$script_version\",\"mode\":\"$mode\",\"os\":\"$telemetry_os\",\"arch\":\"$telemetry_arch\",\"options\":[$(telemetry_options)],\"durationMs\":$3"
  (
    telemetry_id=$installation_id
    if [ -z "$telemetry_id" ] && [ "$installation_id_lookup" -eq 1 ]; then
      telemetry_id=$(installation_label 2>/dev/null || true)
    fi
    generated_id "$telemetry_id" || telemetry_id=""
    telemetry_body="$telemetry_body${telemetry_id:+,\"installationId\":\"$telemetry_id\"}}"
    log "install stats: $telemetry_body"
    curl -fsS -m 3 -o /dev/null -H 'Content-Type: application/json' \
      --data "$telemetry_body" --url "$telemetry_url"
  ) </dev/null >/dev/null 2>&1 &
}

# Says that stats are sent, and how not to, then sends the first.
telemetry_begin() {
  [ -n "$telemetry_url" ] || return 0
  telemetry_started=1
  telemetry_host=$(printf '%s' "$telemetry_url" | sed 's|^[a-z]*://||; s|[/:?#].*||')
  say "  ${dim}Sends install stats to $telemetry_host; --no-telemetry turns them off.$reset"
  say ""
  report started "" 0
}

# The last event, from how the script exits: finished, aborted by ^C, or
# failed at the step it had reached.
telemetry_end() {
  [ "$telemetry_started" -eq 1 ] || return 0
  telemetry_elapsed=$((($(now) - started_at) * 1000))
  case "$1" in
    0) report finished "" "$telemetry_elapsed" ;;
    130) report aborted "$telemetry_step" "$telemetry_elapsed" ;;
    *) report failed "$telemetry_step" "$telemetry_elapsed" ;;
  esac
  telemetry_started=0
}

# Keeps the installation's ID from `kiln-relay platform status`, $1, when
# Kiln generated it.
read_installation_id() {
  telemetry_id=$(printf '%s\n' "$1" | sed -n 's/^Installation \([^ ]*\) (.*/\1/p' | head -n 1)
  generated_id "$telemetry_id" || return 0
  installation_id=$telemetry_id
}

# ------------------------------------------------------------------ steps

# A process's children, through pgrep or /proc.
children_of() {
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -P "$1" 2>/dev/null || true
  else
    awk -v parent="$1" '$4 == parent { print $1 }' /proc/[0-9]*/stat 2>/dev/null || true
  fi
}

# Sends a signal to a process, through sudo for one running as root.
signal() {
  kill "-$1" "$2" 2>/dev/null ||
    { [ "$(id -u)" -ne 0 ] && sudo -n kill "-$1" "$2" 2>/dev/null; } || true
}

# Stops a step and everything it started, such as Docker's installer, so
# nothing keeps changing the machine after the script ends. Each process is
# paused first so it can't start another while its children go.
kill_tree() {
  signal STOP "$1"
  for child in $(children_of "$1"); do kill_tree "$child"; done
  signal TERM "$1"
  signal CONT "$1"
}

step_pid=""
# Keeps the script's own exit status, so cleanup can't turn success into
# failure.
on_exit() {
  code=$?
  if [ -n "$step_pid" ]; then kill_tree "$step_pid"; fi
  if [ -n "${sudo_keeper:-}" ]; then kill "$sudo_keeper" 2>/dev/null || true; fi
  if [ -n "${cli_work:-}" ]; then rm -rf "$cli_work"; fi
  if [ -n "${settings_dir:-}" ]; then rm -rf "$settings_dir"; fi
  if [ "$fancy" -eq 1 ]; then printf '\033[?25h'; fi
  # Stopped while the recovery code was typed.
  if [ -n "$restore" ]; then stty echo 2>/dev/null </dev/tty || true; fi
  telemetry_end "$code" || true
  exit "$code"
}
trap on_exit EXIT
trap 'printf "\n"; exit 130' INT TERM

# How far a step has got, as a short bar, or nothing. Set per step.
step_progress=""
# Set for a step the install can do without: it's marked and skipped.
step_soft=0

progress_bar() {
  done_count=$1
  total=$2
  [ "$total" -gt 0 ] || return 0
  [ "$done_count" -le "$total" ] || done_count=$total
  filled=$((done_count * 12 / total))
  bar=""
  i=0
  while [ "$i" -lt 12 ]; do
    if [ "$i" -lt "$filled" ]; then bar="$bar$bar_full"; else bar="$bar$bar_empty"; fi
    i=$((i + 1))
  done
  printf '%s %3d%%' "$bar" $((done_count * 100 / total))
}

# Runs one step: its command's output goes to the log, and the terminal shows
# one line with a spinner and a timer, then a tick and how long it took.
step() {
  label=$1
  shift
  step_started=$(now)
  telemetry_step_for "$label"
  log ""
  log "---------- $label ----------"
  log "\$ $*"
  step_log_start=$(wc -l <"$log_file")
  # In the background even without a terminal: a `||` here would turn off
  # `set -e` inside the step, so a failed command wouldn't stop it.
  ("$@") >>"$log_file" 2>&1 </dev/null &
  step_pid=$!
  if [ "$fancy" -eq 1 ]; then
    printf '\033[?25l'
    frame=1
    # shellcheck disable=SC2086 # one frame per word
    frames=$(printf '%s\n' $spinner | wc -l)
    while kill -0 "$step_pid" 2>/dev/null; do
      # shellcheck disable=SC2086
      symbol=$(printf '%s\n' $spinner | sed -n "${frame}p")
      frame=$((frame % frames + 1))
      extra=""
      [ -z "$step_progress" ] || extra=$($step_progress 2>/dev/null || true)
      [ -z "$extra" ] || extra="$extra "
      printf '%s  %s%s%s %-26s %s%s%s%s' "$clear_line" "$orange" "$symbol" "$reset" "$label" \
        "$dim" "$extra" "$(duration $(($(now) - step_started)))" "$reset"
      sleep 0.15 2>/dev/null || sleep 1
    done
    printf '\033[?25h'
  fi
  status=0
  wait "$step_pid" || status=$?
  step_pid=""
  step_progress=""
  took=$(duration $(($(now) - step_started)))
  if [ "$status" -ne 0 ] && [ "$step_soft" -eq 1 ]; then
    step_soft=0
    log "(didn't finish; carrying on)"
    printf '%s  %s!%s %-26s %s%s%s\n' "$clear_line" "$dim" "$reset" "$label" "$dim" "$took" "$reset"
    return 1
  fi
  if [ "$status" -ne 0 ]; then
    log "(failed with status $status)"
    printf '%s  %s%s%s %-26s %s%s%s\n' "$clear_line" "$red" "$cross" "$reset" "$label" "$dim" "$took" "$reset"
    # The reason: the step's own `kiln:` line, else the error Docker or a
    # command gave, so it isn't only in the log.
    output=$(tail -n +"$((step_log_start + 1))" "$log_file")
    reason=$(printf '%s\n' "$output" | sed -n 's/^kiln: //p' | tail -n 1)
    [ -n "$reason" ] || reason=$(printf '%s\n' "$output" |
      sed -n 's/.*Error response from daemon: //p; s/^\(.*[Ee]rror: .*\)$/\1/p' | tail -n 1)
    [ -n "$reason" ] || reason="$label didn't finish."
    fail "$reason"
  fi
  step_soft=0
  printf '%s  %s%s%s %-26s %s%s%s\n' "$clear_line" "$green" "$tick" "$reset" "$label" "$dim" "$took" "$reset"
  report step "$telemetry_step" $((($(now) - step_started) * 1000))
}

# Exits a step's command with a reason the step shows.
stop() {
  printf 'kiln: %s\n' "$*"
  exit 1
}

# ----------------------------------------------------------------- asking

# Whether there's a terminal to ask on. /dev/tty can exist without one, as
# under cron or `docker run` without -t, so it has to open.
has_terminal() {
  (: </dev/tty) 2>/dev/null
}

# Yes/no on the terminal; --yes answers yes. Without a terminal to ask on,
# it's a no.
confirm() {
  [ "$assume_yes" -eq 1 ] && return 0
  has_terminal || return 1
  asked=1
  printf '  %s [Y/n] ' "$1" >/dev/tty
  read -r reply </dev/tty || return 1
  case "$reply" in
    "" | [Yy] | [Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# A line of text from the terminal, or the default, left in $answer. It
# reads in this shell rather than a $( ) one: sudo passes ^C on only to the
# shell it started, which can't stop while it waits on a subshell.
ask() {
  answer=$2
  if [ "$assume_yes" -eq 1 ] || ! has_terminal; then return; fi
  printf '  %s ' "$1" >/dev/tty
  read -r answer </dev/tty || answer=""
}

public_ip() {
  for service in https://api.ipify.org https://ifconfig.me/ip; do
    if command -v curl >/dev/null 2>&1; then
      address=$(curl -fsS --max-time 5 "$service" 2>/dev/null || true)
    elif command -v wget >/dev/null 2>&1; then
      address=$(wget -qO- -T 5 "$service" 2>/dev/null || true)
    else
      address=""
    fi
    case "$address" in
      *[!0-9.]* | "") ;;
      *) printf '%s' "$address"; return ;;
    esac
  done
  hostname -I 2>/dev/null | awk '{print $1}'
}

# ----------------------------------------------------------------- Docker

# How this script runs Docker: `docker`, or `sudo docker` for a user who
# can't reach Docker's socket.
docker_cmd="docker"
dk() { $docker_cmd "$@"; }

# Runs a command as root: directly, or through sudo.
as_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  else
    sudo "$@"
  fi
}

# Asks for the sudo password now, if it needs one, rather than mid-step
# behind a spinner, and keeps it fresh until the script ends.
need_root() {
  [ "$(id -u)" -eq 0 ] && return 0
  command -v sudo >/dev/null 2>&1 ||
    fail "Kiln needs to run as root here. Run it as root, or install sudo."
  if ! sudo -n true 2>/dev/null; then
    has_terminal || fail "Kiln needs sudo. Run it again from a terminal, or as root."
    printf '  Kiln needs your password to set things up.\n' >/dev/tty
    # shellcheck disable=SC2024 # the terminal is for sudo's prompt
    sudo -v </dev/tty || fail "Kiln needs sudo to continue."
  fi
  if [ -z "${sudo_keeper:-}" ]; then
    (while kill -0 $$ 2>/dev/null; do sudo -n true 2>/dev/null; sleep 50; done) >/dev/null 2>&1 &
    sudo_keeper=$!
  fi
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2" || stop "Couldn't download $1. Check this machine is online."
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1" || stop "Couldn't download $1. Check this machine is online."
  else
    stop "Installing Docker needs curl or wget."
  fi
}

# A field of /etc/os-release, such as ID ("rocky") or ID_LIKE ("rhel centos").
os_field() {
  [ -r /etc/os-release ] || return 0
  sed -n "s/^$1=//p" /etc/os-release | tr -d '"' | head -n 1
}

# Which way this system gets Docker, or nothing when Kiln can't install it.
docker_installer() {
  [ "$(uname -s)" = "Linux" ] || return 0
  id=$(os_field ID)
  like=$(os_field ID_LIKE)
  case "$id" in
    alpine) echo apk ;;
    arch | manjaro | endeavouros) echo pacman ;;
    rocky | almalinux | ol) echo centos-repo ;;
    *)
      case " $id $like " in
        *" debian "* | *" ubuntu "* | *" fedora "* | *" centos "* | *" rhel "* | *" raspbian "* | *" sles "*)
          echo get-docker ;;
      esac
      ;;
  esac
}

install_docker() {
  case "$(docker_installer)" in
    apk) as_root apk add --no-cache docker ;;
    pacman) as_root pacman -Sy --noconfirm --needed docker ;;
    centos-repo)
      # Docker publishes no packages for these; its CentOS ones are the
      # documented way.
      as_root dnf -y install dnf-plugins-core
      as_root dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo
      as_root dnf -y install docker-ce docker-ce-cli containerd.io
      ;;
    get-docker)
      # Docker's own script, for the distributions it supports.
      script=$(mktemp)
      download https://get.docker.com "$script"
      as_root sh "$script"
      rm -f "$script"
      ;;
  esac
  command -v docker >/dev/null 2>&1 ||
    stop "Docker installed without a docker command. See https://docs.docker.com/engine/install/"
}

start_docker() {
  if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
    as_root systemctl enable --now docker || as_root systemctl start docker
  elif command -v rc-service >/dev/null 2>&1; then
    as_root rc-update add docker default || true
    as_root rc-service docker start
  elif command -v service >/dev/null 2>&1; then
    as_root service docker start
  else
    stop "Start Docker, then run this again."
  fi
  attempts=0
  until docker_reachable; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 30 ] || stop "Docker didn't start."
    sleep 1
  done
}

# Finds how to reach Docker: as this user, or with sudo.
docker_reachable() {
  if docker info >/dev/null 2>&1; then
    docker_cmd="docker"
    return 0
  fi
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 &&
    sudo -n docker info >/dev/null 2>&1; then
    docker_cmd="sudo docker"
    return 0
  fi
  return 1
}

# The daemon is recent enough, and can pull and run a container.
check_docker() {
  version=$(dk version --format '{{.Server.Version}}' 2>/dev/null || true)
  echo "Docker $version, run as: $docker_cmd"
  major=${version%%.*}
  case "$major" in
    "" | *[!0-9]*) stop "Docker didn't say which version it is." ;;
  esac
  [ "$major" -ge 20 ] ||
    stop "Docker $version is too old. Update it to 25 or newer."
  dk run --rm --pull missing hello-world ||
    stop "Docker couldn't run a test container."
}

# Warns on a machine under Kiln's minimum; it may still suit a small Relay.
check_memory() {
  [ -r /proc/meminfo ] || return 0
  kibibytes=$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)
  case "$kibibytes" in
    "" | *[!0-9]*) return 0 ;;
  esac
  [ "$kibibytes" -lt 1800000 ] || return 0
  say "This machine has $((kibibytes / 1024)) MB of memory. Kiln needs at least 2 GB, and 4 GB or more is recommended."
}

# What needs doing before Docker works; asked up front, so the rest runs
# without stopping.
plan_docker() {
  docker_missing=0
  docker_stopped=0
  if ! command -v docker >/dev/null 2>&1; then
    docker_missing=1
    [ "$install_docker_allowed" -eq 1 ] ||
      fail "Docker isn't installed. Install it, then run this again."
    if [ "$(uname -s)" = "Darwin" ]; then
      fail "Install Docker Desktop for Mac, start it, then run this again."
    fi
    [ -n "$(docker_installer)" ] ||
      fail "Kiln can't install Docker on this system. Install it, then run this again."
    confirm "Kiln needs Docker. Install it now?" ||
      fail "Kiln needs Docker. Run this again and choose Y, or add --yes."
    need_root
  elif ! docker_reachable; then
    if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
      need_root
      docker_reachable && return 0
    fi
    docker_stopped=1
    confirm "Docker isn't running. Start it?" ||
      fail "Start Docker, then run this again."
    need_root
  fi
}

# Stops before anything starts when Docker must be installed and there's no
# terminal to ask, as over ssh without -t: installing it needs consent,
# which --yes gives. Shows the command again with --yes added, from the site
# that served this.
refuse_unasked_docker() {
  [ "$assume_yes" -eq 0 ] && [ "$install_docker_allowed" -eq 1 ] || return 0
  ! command -v docker >/dev/null 2>&1 || return 0
  [ "$(uname -s)" != "Darwin" ] && [ -n "$(docker_installer)" ] || return 0
  ! has_terminal || return 0
  site=${telemetry_site_url%/api/telemetry/install}
  log "kiln: no terminal to ask before installing Docker"
  printf '\n  %s%s Kiln needs Docker, and there'"'"'s no terminal here to ask before installing it.%s\n' "$red" "$cross" "$reset" >&2
  printf '  Run this again with --yes to install it:\n\n' >&2
  printf '    curl -fsSL %s/install | sh -s --%s --yes\n\n' "${site:-https://kiln.site}" "$options_given" >&2
  if [ "$(id -u)" -ne 0 ] && ! sudo -n true 2>/dev/null; then
    printf '  Installing Docker needs root: run it as root, or where sudo asks no password.\n' >&2
  fi
  printf '  Or run it from a terminal (ssh -t) to be asked.\n\n' >&2
  exit 1
}

# ------------------------------------------------------------------- Kiln

# Pulls the Relay image, with a bar from the layers Docker reports.
pull_progress() {
  tail -n +"$((step_log_start + 1))" "$log_file" | awk -F': ' '
    /: (Pulling fs layer|Waiting|Downloading|Already exists|Download complete|Pull complete)/ { seen[$1] = 1 }
    /: (Already exists|Download complete|Pull complete)$/ { done[$1] = 1 }
    END { t = 0; d = 0; for (l in seen) t++; for (l in done) d++; print d, t }
  ' | {
    read -r finished total
    progress_bar "$finished" "$total"
  }
}

pull_relay() {
  # A local image (a build, or one already here) is fine when the registry
  # doesn't have it.
  dk pull "$image" || dk image inspect "$image" >/dev/null ||
    stop "Couldn't download Kiln. Check this machine can reach ghcr.io."
}

# Waits for a container's health check to pass, or the Relay to stop.
wait_healthy() {
  name=$1
  limit=$2
  waited=0
  until [ "$(dk inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$name" 2>/dev/null)" = "healthy" ]; do
    if [ "$(dk inspect --format '{{.State.Running}}' "$container" 2>/dev/null)" != "true" ]; then
      dk logs --tail 40 "$container" 2>&1 || true
      stop "Kiln's Relay stopped. Its last lines are in the install log."
    fi
    waited=$((waited + 2))
    if [ "$waited" -ge "$limit" ]; then
      dk logs --tail 40 "$container" 2>&1 || true
      stop "This is taking too long. The Relay's last lines are in the install log."
    fi
    sleep 2
  done
  dk inspect --format '{{.Name}} {{.Config.Image}} healthy' "$name"
}

# Where `docker run` writes the ID of the container it created, so a run
# that fails after creating it, as when a port is taken, removes that one
# container and no other: not a Relay another install started meanwhile.
relay_cidfile=""
new_relay_cidfile() {
  relay_cidfile=$(mktemp -u "${TMPDIR:-/tmp}/kiln-relay-cid.XXXXXX")
}

# Removes that file as whoever ran Docker, which wrote it.
remove_relay_cidfile() {
  case "$docker_cmd" in
    sudo*) sudo rm -f "$relay_cidfile" ;;
    *) rm -f "$relay_cidfile" ;;
  esac
}

# The container the failed run created, if it never ran. The run fails.
remove_unstarted() {
  created=$(cat "$relay_cidfile" 2>/dev/null || true)
  remove_relay_cidfile
  if [ -n "$created" ] &&
    [ "$(dk inspect --format '{{.State.Status}}' "$created" 2>/dev/null)" = "created" ]; then
    # Not forced, so Docker refuses if it started after all.
    dk rm "$created" >/dev/null 2>&1 || true
  fi
  return 1
}

# Starts the Relay's container with these `docker run` flags and image. The
# host's filesystem goes at /host for the Relay's Files page, as Hearth's
# Mount host files button puts it, unless --no-host-files: Docker shares the
# host's later mounts with the Relay where the host's root is a shared mount,
# and mounts it without them elsewhere. SELinux would keep the Relay from
# reading most host files, so its label is lifted there. Docker Desktop's
# host is its own VM, so a Relay there goes without, as does one Docker
# won't start with the mount.
run_relay() {
  mount_host=$host_files
  security=""
  if [ -n "$mount_host" ]; then
    case "$(dk info --format '{{.OperatingSystem}}' 2>/dev/null || true)" in
      *"Docker Desktop"*)
        log "Docker Desktop runs in its own VM; not mounting host files"
        mount_host=""
        ;;
    esac
  fi
  if [ -n "$mount_host" ]; then
    case "$(dk info --format '{{.SecurityOptions}}' 2>/dev/null || true)" in
      *selinux*) security="label=disable" ;;
    esac
  fi
  # Docker keeps everything a container prints unless told otherwise, so the
  # Relay's own logs get Kiln's usual limit. The label says it's Kiln's, so an
  # update brings the one the installation has set. Other drivers have limits
  # of their own.
  log_limit=""
  case "$(dk info --format '{{.LoggingDriver}}' 2>/dev/null || true)" in
    json-file | local) log_limit="--log-opt max-size=20m --log-opt max-file=5 --label kiln.log-limit=100m" ;;
  esac
  propagation=rslave
  run_errors=$(mktemp)
  while :; do
    new_relay_cidfile
    # shellcheck disable=SC2086 # the log limit's flags and values
    if dk run --detach --cidfile "$relay_cidfile" --name "$container" --restart unless-stopped \
      ${mount_host:+--mount "type=bind,source=/,target=/host,bind-propagation=$propagation"} \
      ${security:+--security-opt "$security"} \
      $log_limit \
      "$@" 2>"$run_errors"; then
      cat "$run_errors" >&2
      rm -f "$run_errors"
      remove_relay_cidfile
      return 0
    fi
    cat "$run_errors" >&2
    remove_unstarted || true
    if [ -z "$mount_host" ]; then
      rm -f "$run_errors"
      return 1
    fi
    if [ "$propagation" = rslave ] && grep -q "not a shared or slave mount" "$run_errors"; then
      log "the host's root isn't a shared mount; mounting host files without the host's later mounts"
      propagation=rprivate
    else
      # Host files can be mounted from Hearth later; the Relay comes first.
      log "the Relay didn't start with host files mounted; starting it without them"
      mount_host=""
      security=""
    fi
  done
}

start_platform_relay() {
  dk volume create "$volume" >/dev/null
  run_relay \
    --volume /var/run/docker.sock:/var/run/docker.sock \
    --volume "$volume:/data" \
    ${sftp_publish:+--publish "${sftp_bind:+$sftp_bind:}$sftp_port:2022"} \
    --env KILN_RELAY_MODE=platform \
    --env KILN_RELAY_CONTAINER="$container" \
    --env KILN_URL="$url" \
    --env KILN_PLATFORM_HEARTH_PORT="$port" \
    --env KILN_PLATFORM_PROXY="$proxy" \
    --env KILN_INSTALL_METHOD=script \
    --env KILN_INSTALL_DOCKER_INSTALLED="${docker_missing:-0}" \
    ${do_not_track:+--env "$do_not_track"} \
    ${KILN_ACME_CA_SERVER:+--env KILN_RELAY_ACME_CA_SERVER="$KILN_ACME_CA_SERVER"} \
    ${bind_address:+--env KILN_PLATFORM_HEARTH_BIND="$bind_address"} \
    ${hearth_image:+--env KILN_PLATFORM_HEARTH_IMAGE="$hearth_image"} \
    ${namespace:+--env KILN_RELAY_RESOURCE_NAMESPACE="$namespace"} \
    ${game_host:+--env KILN_RELAY_GAME_HOST="$game_host"} \
    ${settings_file:+--env-file "$settings_file"} \
    "$image"
}

# Kiln's recovery code, from KILN_RECOVERY_CODE or typed without showing.
ask_recovery_code() {
  recovery_code=${KILN_RECOVERY_CODE:-}
  [ -z "$recovery_code" ] || return 0
  has_terminal ||
    fail "Restoring needs Kiln's recovery code: set KILN_RECOVERY_CODE, or run this in a terminal."
  asked=1
  printf '  Recovery code (kiln-rk-…): ' >/dev/tty
  stty -echo </dev/tty 2>/dev/null || true
  read -r recovery_code </dev/tty || recovery_code=""
  stty echo </dev/tty 2>/dev/null || true
  printf '\n' >/dev/tty
  [ -n "$recovery_code" ] || fail "Restoring needs Kiln's recovery code."
}

# Puts the backup back into the Relay's data, before its first start as
# Kiln's Relay. The code goes on standard input, so it's in no process list
# or log. Moving Kiln under a Relay here, it may have none: the Relay opens
# the backup with its own key when that works, and reads no code.
restore_backup() {
  dk volume create "$volume" >/dev/null
  # Named, so the Relay knows which container, and so which volume, is its
  # own. --move stops it unless the volume is of the Relay that made the
  # backup, where a wrong volume would be restored onto as a new machine.
  restore_name="${container}-restore-$$"
  move_flag=""
  [ "$move" -eq 0 ] || move_flag="--move"
  # shellcheck disable=SC2086 # one flag, or none
  restored=$(printf '%s\n' "$recovery_code" | dk run --rm -i --entrypoint kiln-relay \
    --name "$restore_name" \
    --volume /var/run/docker.sock:/var/run/docker.sock \
    --volume "$volume:/data" \
    --volume "$restore:/restore.kiln:ro" \
    --env KILN_RELAY_MODE=platform \
    --env KILN_RELAY_CONTAINER="$restore_name" \
    --env KILN_URL="$url" \
    --env KILN_INSTALL_METHOD=script \
    --env KILN_INSTALL_DOCKER_INSTALLED="${docker_missing:-0}" \
    ${do_not_track:+--env "$do_not_track"} \
    ${bind_address:+--env KILN_PLATFORM_HEARTH_BIND="$bind_address"} \
    ${hearth_image:+--env KILN_PLATFORM_HEARTH_IMAGE="$hearth_image"} \
    ${namespace:+--env KILN_RELAY_RESOURCE_NAMESPACE="$namespace"} \
    "$image" platform restore /restore.kiln $move_flag 2>&1) || {
    printf '%s\n' "$restored"
    stop "$(printf '%s\n' "$restored" | sed -n 's/^Error: //p' | tail -n 1)"
  }
  printf '%s\n' "$restored"
}

# Whether the restore just run stopped for want of a recovery code, before it
# changed anything: the Relay's own key didn't open the backup, or it has
# none, and the code it read was the empty line it was given.
restore_wanted_code() {
  tail -n +"$((step_log_start + 1))" "$log_file" |
    grep -qE "made with another recovery code|isn't a Kiln recovery code"
}

# A private directory for the settings file, which is removed on exit.
make_settings_dir() {
  [ -z "${settings_dir:-}" ] || return 0
  settings_dir=$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/kiln-install-settings.XXXXXX") ||
    fail "There's nowhere private to keep the Relay's settings."
}

# Hearth's settings in the restored record, such as email, into a file of
# NAME=VALUE lines, since the Relay passes on its own container's settings
# in their place. The settings go only to that file, never to the log, nor
# to Docker's, which may be sent off the machine.
read_hearth_settings() {
  dk run --rm --network none --log-driver none --entrypoint kiln-relay \
    --volume "$volume:/data" \
    --env KILN_RELAY_MODE=platform \
    --env KILN_URL="$url" \
    ${namespace:+--env KILN_RELAY_RESOURCE_NAMESPACE="$namespace"} \
    "$image" platform environment >"$settings_dir/restored" ||
    stop "Couldn't read Hearth's settings from the restored backup."
}

# The Relay container's settings file: the restored ones, then those from
# --env and taken from the Relay that ran here, which win. Names only are kept
# for saying what it set.
write_settings_file() {
  settings_file="$settings_dir/relay.env"
  : >"$settings_file"
  if [ -s "$settings_dir/restored" ]; then
    while IFS= read -r line; do
      has_setting "${line%%=*}" || printf '%s\n' "$line" >>"$settings_file"
    done <"$settings_dir/restored"
  fi
  [ -z "$settings" ] || printf '%s\n' "$settings" >>"$settings_file"
  setting_names=$(sed 's/=.*//' "$settings_file" | tr '\n' ' ' | sed 's/ $//; s/ /, /g')
  if [ -z "$setting_names" ]; then
    rm -f "$settings_file"
    settings_file=""
  fi
}

start_node_relay() {
  dk volume create "$volume" >/dev/null
  # Behind Traefik, Kiln reaches the Relay on 443 and nothing else needs
  # 4100; the Relay joins once its HTTPS works, from join_when_https.
  relay_port="--publish 4100:4100"
  relay_join=$join
  if [ "$proxy" = "traefik" ]; then
    relay_port=""
    relay_join=""
  fi
  # Connecting to Kiln itself, the Relay needs no port of its own.
  [ "$proxy" != "hearth" ] || relay_port=""
  # shellcheck disable=SC2086 # the port's flag and value
  run_relay \
    --volume /var/run/docker.sock:/var/run/docker.sock \
    --volume "$volume:/data" \
    $relay_port ${sftp_publish:+--publish "${sftp_bind:+$sftp_bind:}$sftp_port:2022"} \
    --env KILN_RELAY_HOST="$relay_host" \
    ${do_not_track:+--env "$do_not_track"} \
    ${proxy:+--env KILN_RELAY_PROXY="$proxy"} \
    ${public_route:+--env KILN_RELAY_PUBLIC_ROUTE="$public_route"} \
    ${KILN_ACME_CA_SERVER:+--env KILN_RELAY_ACME_CA_SERVER="$KILN_ACME_CA_SERVER"} \
    ${relay_join:+--env KILN_RELAY_JOIN="$relay_join"} \
    ${namespace:+--env KILN_RELAY_RESOURCE_NAMESPACE="$namespace"} \
    ${game_host:+--env KILN_RELAY_GAME_HOST="$game_host"} \
    ${settings_file:+--env-file "$settings_file"} \
    "$image"
  waited=0
  until [ "$(dk inspect --format '{{.State.Health.Status}}' "$container" 2>/dev/null)" = "healthy" ]; do
    waited=$((waited + 2))
    if [ "$waited" -ge 240 ]; then
      dk logs --tail 40 "$container" 2>&1 || true
      stop "The Relay didn't start. Its last lines are in the install log."
    fi
    sleep 2
  done
}

# A joining Relay's lines: its container's log, or the `pair join` run on a
# Relay that was already here. The link itself never shows in either.
join_output=""
join_lines() {
  if [ -n "$join_output" ]; then
    cat "$join_output" 2>/dev/null || true
  else
    dk logs "$container" 2>&1 || true
  fi
}

# Waits for a line saying the join got as far as $1, or ended. A join
# that ended badly leaves the Relay's reason as the step's.
wait_join() {
  waited=0
  while [ "$waited" -lt "$2" ]; do
    lines=$(join_lines)
    case "$lines" in
      *"$1"* | *"Paired with Hearth"*) return 0 ;;
      *"join expired"* | *"already joined with this link"* | *"Joining needs"* | *"isn't a join link"*)
        printf 'kiln: %s\n' "$(printf '%s\n' "$lines" | grep -E "expired|already joined|Joining needs|join link" | tail -n 1)"
        return 1
        ;;
    esac
    sleep 2
    waited=$((waited + 2))
  done
  printf 'kiln: %s\n' "The Relay didn't hear from Hearth. Its last line: $(printf '%s\n' "$lines" | tail -n 1)"
  return 1
}
wait_announced() { wait_join "Confirm this Relay in Hearth:" 600; }
wait_confirmed() { wait_join "Paired with Hearth" 1900; }

# Joins Hearth: until Hearth has the Relay, where to confirm it, until
# someone does, then done.
join_hearth() {
  step "Reaching Hearth" wait_announced
  confirm_url=$(join_lines | sed -n 's/.*Confirm this Relay in Hearth: //p' | tail -n 1)
  fingerprint=$(join_lines | sed -n 's/^Joining .* as //p' | tail -n 1)
  if [ -n "$confirm_url" ]; then
    say ""
    say "  Confirm this Relay in Hearth:"
    say "  $arrow $bold$confirm_url$reset"
    [ -z "$fingerprint" ] || say "  ${dim}Fingerprint $fingerprint$reset"
    [ -z "$fingerprint" ] || say "  ${dim}Or run: kiln relays confirm ${confirm_url##*join=} --fingerprint $fingerprint$reset"
    say ""
    step "Waiting for confirmation" wait_confirmed
  fi
  say ""
  say "  ${green}${bold}Relay added$reset ${dim}in $(duration $(($(now) - started_at)))$reset"
  say ""
  if [ "$public_route" = "check" ]; then
    say "  ${dim}It connects to Kiln. Kiln moves it to its own HTTPS if the$reset"
    say "  ${dim}internet can reach this machine.$reset"
    say ""
  fi
  host_files_note
  say "  ${dim}Install log: $log_file$reset"
  say ""
}

# Says so when the Relay has this machine's files mounted, since that gives
# whoever may edit its host files in Kiln the run of them.
host_files_note() {
  [ "$(dk inspect --format '{{range .Mounts}}{{if eq .Destination "/host"}}1{{end}}{{end}}' "$container" 2>/dev/null || true)" = 1 ] || return 0
  say "  ${dim}The Relay has this machine's files mounted: anyone allowed to$reset"
  say "  ${dim}edit its host files in Kiln can change any file here.$reset"
  say ""
}

# Whether a domain resolves to this machine's address.
points_here() {
  command -v getent >/dev/null 2>&1 || return 0
  getent ahostsv4 "$1" 2>/dev/null | awk '{print $1}' | grep -qxF "$address"
}

# What's listening on a port: a container's name, "another program", or
# nothing.
port_owner() {
  owner=$(dk ps --filter "publish=$1" --format '{{.Names}}' 2>/dev/null | head -n 1)
  if [ -n "$owner" ]; then
    printf '%s' "$owner"
    return
  fi
  # Listening sockets, by port in hex: 0050 is 80.
  if awk 'NR > 1 && $4 == "0A" { split($2, local, ":"); print local[2] }' \
    /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -qx "$(printf '%04X' "$1")"; then
    printf 'another program'
  fi
}

# What's listening on ports 80 or 443, the same way.
web_ports_owner() {
  for published in 80 443; do
    owner=$(port_owner "$published")
    if [ -n "$owner" ]; then
      printf '%s' "$owner"
      return
    fi
  done
}

# Stops before starting anything when a port the Relay publishes is taken,
# naming what has it, rather than failing halfway through.
check_ports() {
  telemetry_step="port-check"
  if [ "$mode" = "node" ] && [ "$proxy" = "traefik" ]; then
    owner=$(web_ports_owner)
    [ -z "$owner" ] ||
      fail "Port 80 or 443 is in use by $owner, and the Relay's Traefik needs them. Run this again with --proxy none added to use port 4100 instead."
  elif [ "$mode" = "node" ] && [ "$proxy" = "none" ]; then
    owner=$(port_owner 4100)
    [ -z "$owner" ] ||
      fail "Port 4100 is in use by $owner, and a Relay needs it for Kiln to reach it."
  fi
  # Moving under a Relay here, its App domains depend on Kiln's Traefik.
  if [ "$move" -eq 1 ] && [ "$proxy" = "traefik" ]; then
    owner=$(web_ports_owner)
    [ -z "$owner" ] ||
      fail "Port 80 or 443 is in use by $owner, and Kiln's Traefik needs them to serve Kiln and this machine's App domains. Stop it (Coolify's proxy from Coolify's Proxy page, or Coolify starts it again), then run this again."
  fi
  # Bound to one address, Kiln can share the port with another's.
  if [ "$mode" = "platform" ] && [ -z "$bind_address" ]; then
    owner=$(port_owner "$port")
    case "$owner" in
      "" | "$hearth") ;;
      *) fail "Port $port, for Kiln, is in use by $owner. Free it, or run this again with another --port." ;;
    esac
  fi
  [ -n "$sftp_publish" ] || return 0
  owner=$(port_owner "$sftp_port")
  [ -n "$owner" ] || return 0
  free=$((sftp_port + 1))
  while [ -n "$(port_owner "$free")" ] && [ "$free" -lt $((sftp_port + 100)) ]; do
    free=$((free + 1))
  done
  fail "Port $sftp_port, for SFTP, is in use by $owner. Run this again with --sftp-port ${sftp_bind:+$sftp_bind:}$free added to use $free instead."
}

# How Kiln reaches an added machine's Relay: through the Relay's own
# Traefik on ports 80 and 443, with a Let's Encrypt certificate for its
# address, or at the Relay's own HTTPS on port 4100 when something else has
# 80 or 443. A Relay's data from before keeps how it was reached.
choose_node_proxy() {
  case "$proxy" in
    traefik | none | hearth | "") ;;
    *) fail "--proxy with --node must be traefik, none, or hearth." ;;
  esac
  stored=$(stored_proxy_mode)
  if [ -n "$stored" ]; then
    log "the Relay's data keeps proxy mode $stored"
    proxy=$stored
    return 0
  fi
  # Joining, the Relay connects to Kiln itself and is added right away, with
  # no ports opened. Kiln then checks whether the internet reaches this
  # machine, and moves it to its own HTTPS if it does.
  if [ -z "$proxy" ] && [ -n "$join" ] && [ "$connects_itself" -eq 1 ] &&
    ! joins_local_hearth; then
    proxy=hearth
    public_route=check
    return 0
  fi
  # The installer checks the Relay's HTTPS with curl before it joins.
  if [ "$proxy" = "traefik" ] && ! command -v curl >/dev/null 2>&1; then
    fail "Checking the Relay's HTTPS needs curl. Install curl, or run this again with --proxy none."
  fi
  [ -z "$proxy" ] || return 0
  # Let's Encrypt checks a name or an IPv4 address.
  case "$relay_host" in
    *:*)
      proxy=none
      return 0
      ;;
  esac
  if ! command -v curl >/dev/null 2>&1; then
    log "no curl to check HTTPS with"
    say "  curl isn't installed, so Kiln will reach this Relay at"
    say "  port 4100 instead."
    asked=1
    proxy=none
    return 0
  fi
  owner=$(web_ports_owner)
  if [ -z "$owner" ]; then
    proxy=traefik
    return 0
  fi
  log "ports 80/443 are used by: $owner"
  say "  Port 80 or 443 is in use by $owner, so Kiln will reach"
  say "  this Relay at port 4100 instead."
  asked=1
  proxy=none
}

# Whether the join link's Hearth is on this machine, which Kiln never asks a
# Relay to connect to.
joins_local_hearth() {
  case "$join" in
    *://localhost[:/#]* | *://127.* | *://\[::1\]*) return 0 ;;
  esac
  return 1
}

# The proxy mode a Relay's data here already has, or nothing: read with the
# Relay's own image, whose entrypoint is Node.
stored_proxy_mode() {
  docker_reachable || return 0
  dk volume inspect "$volume" >/dev/null 2>&1 || return 0
  dk run --rm --network none --volume "$volume:/data:ro" "$image" \
    -e 'try { process.stdout.write(JSON.parse(require("fs").readFileSync("/data/proxy.json", "utf8")).mode) } catch {}' \
    2>>"$log_file" | grep -Ex 'none|hearth|traefik|coolify' || true
}

# Waits for the Relay's address to answer over HTTPS with a certificate for
# it, asking this machine's Traefik directly: a router may not send a
# machine's own public address back to it.
wait_relay_https() {
  insecure=""
  # A test directory's certificates aren't trusted.
  [ -z "${KILN_ACME_CA_SERVER:-}" ] || insecure="-k"
  deadline=$(($(now) + 180))
  until curl -sS $insecure --max-time 5 -o /dev/null \
    --connect-to "$relay_host:443:127.0.0.1:443" "https://$relay_host/" 2>/dev/null; do
    if [ "$(now)" -ge "$deadline" ]; then
      curl -sS $insecure --max-time 5 -o /dev/null \
        --connect-to "$relay_host:443:127.0.0.1:443" "https://$relay_host/" || true
      stop "HTTPS isn't working yet."
    fi
    sleep 3
  done
}

# Let's Encrypt couldn't check the Relay's address, as when ports 80 and
# 443 there reach another machine. A Relay this install just made, which
# hasn't joined anything, starts again connecting to Kiln itself when its
# release can and it's joining, else at port 4100.
use_direct_port() {
  say ""
  say "  Let's Encrypt couldn't reach this machine at $relay_host"
  say "  on port 80."
  if [ "$volume_created" -eq 1 ] && [ -n "$join" ] &&
    relay_feature control-dial; then
    say "  It will connect to Kiln itself instead, with no ports"
    say "  opened, and its consoles and files will go through Kiln."
    say ""
    proxy=hearth
    step "Switching to connecting to Kiln" remove_new_relay
    step "Starting the Relay" start_node_relay
    return 0
  fi
  say "  Ports 80 and 443 there have to lead here."
  if [ "$volume_created" -eq 1 ] && [ -z "$(port_owner 4100)" ] &&
    confirm "Use port 4100 instead?"; then
    say ""
    proxy=none
    step "Switching to port 4100" remove_new_relay
    step "Starting the Relay" start_node_relay
    return 0
  fi
  fail "Forward ports 80 and 443 at $relay_host to this machine, then run this again."
}

# Removes the Relay this install just started, its Traefik, and its new
# volume.
remove_new_relay() {
  dk rm -f "$container" >/dev/null
  traefik=$(dk container inspect --format \
    '{{.Id}} {{index .Config.Labels "kiln.relay.infrastructure"}}' \
    "${prefix}kiln-traefik" 2>/dev/null || true)
  case "$traefik" in
    *" traefik") dk rm -f "${traefik%% *}" >/dev/null ;;
  esac
  dk volume rm "$volume" >/dev/null
}

# Whether the downloaded Relay release can do $1, from the features its
# image is labeled with.
relay_feature() {
  features=$(dk image inspect \
    --format '{{index .Config.Labels "io.kiln.relay.features"}}' "$image" 2>/dev/null || true)
  for feature in $(printf '%s' "$features" | tr ',' ' '); do
    [ "$feature" != "$1" ] || return 0
  done
  return 1
}

# Downloads the release and starts the Relay here afresh from it. A Relay
# it can't replace, as when the release is older or can't be downloaded,
# stays as it is.
refresh_relay() {
  step_progress=pull_progress
  step_soft=1
  step "Downloading Kiln" pull_relay || return 0
  if ! relay_feature replace; then
    log "this Relay release can't replace a Relay; leaving it as it is"
    return 0
  fi
  step_soft=1
  step "Restarting the Relay" replace_relay && return 0
  reason=$(tail -n +"$((step_log_start + 1))" "$log_file" | sed -n 's/^kiln: //p' | tail -n 1)
  [ -n "$reason" ] || reason="The Relay couldn't be restarted, so it stays as it was."
  say ""
  say "  $reason"
  say "  ${dim}Install log: $log_file$reset"
  say ""
}

# Replaces the Relay here with one from the downloaded image, keeping its
# settings and data: the image does it as Kiln updates a Relay, and puts
# the old one back if the new one doesn't become healthy. Ctrl-C stops
# waiting for it, not the replacement.
replace_relay() {
  dk run --rm --sig-proxy=false --network none --volumes-from "$container" \
    "$image" dist/src/replace-relay.mjs "$container" "$image"
}

# One line per container on this machine from the Relay's image (it labels
# them io.kiln.component=relay) that runs or ran a plain Relay on a volume:
# running (true or false), name, and the volume at /data. A Relay in platform
# mode is another Kiln's own, and isn't one Kiln moves under.
plain_relays() {
  dk ps --all --quiet --filter label=io.kiln.component=relay 2>/dev/null | while read -r id; do
    dk inspect --format '{{.State.Running}} {{.Name}} {{range .Mounts}}{{if eq .Destination "/data"}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}{{end}} {{range .Config.Env}}{{if eq . "KILN_RELAY_MODE=platform"}}platform{{end}}{{end}}' \
      "$id" 2>/dev/null
  done | awk '$3 != "" && $3 != "platform" && $4 != "platform" { sub(/^\//, "", $2); print $1, $2, $3 }'
}

# One line per container here, running or not, that a Relay made, such as a
# game server, App or database: its name, then the namespace of the Relay
# that made it, which one without a namespace leaves off.
relay_made() {
  dk ps --all --filter label=kiln.relay.owned=true \
    --format '{{.Names}} {{.Label "kiln.relay.owner"}}' 2>/dev/null
}

# The namespace a Relay's container was started with, or nothing.
relay_namespace() {
  dk inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" 2>/dev/null |
    sed -n 's/^KILN_RELAY_RESOURCE_NAMESPACE=//p' | head -n 1
}

# Restoring onto this machine's Relay: which volume holds its data, and the
# container that ran on it. A volume that's named is the one Kiln moves
# onto, once nothing runs on it, so it must be there. Otherwise the one
# stopped plain Relay here is offered. Coolify removes a Relay's container
# when it stops it, so finding none restores onto a new volume, as on a new
# machine, unless what a Relay made is still here: its data is in a volume
# that has to be named, or Kiln would come back without it. A namespace of
# its own says Kiln is restored beside what other Relays run here.
find_relay_data() {
  docker_reachable || return 0
  if [ -n "$data_volume" ]; then
    if ! dk volume inspect "$volume" >/dev/null 2>&1; then
      [ -z "$restore" ] ||
        fail "There's no volume named $volume here. With --restore, --data-volume names the volume of the Relay Kiln moves under; \`docker volume ls\` lists them. To restore onto a new volume, as on a new machine, leave it out."
      return 0
    fi
    [ -z "$restore" ] || move=1
    users=$(dk ps --filter "volume=$volume" --format '{{.Names}}' 2>/dev/null | tr '\n' ' ' | sed 's/ $//')
    [ -z "$users" ] ||
      fail "$users still runs on the volume $volume. Stop it (in Coolify, stop its resource), then run this again."
    old_relay=$(plain_relays | awk -v volume="$volume" '$1 == "false" && $3 == volume { print $2; exit }')
    return 0
  fi
  [ -n "$restore" ] || return 0
  found=$(plain_relays)
  # A Relay running under another namespace than the one given isn't the one
  # Kiln moves under: Kiln is restored beside it.
  if [ -n "$namespace" ] && [ -n "$found" ]; then
    found=$(printf '%s\n' "$found" | while read -r is_running name data; do
      if [ "$is_running" = "true" ] && [ "$(relay_namespace "$name")" != "$namespace" ]; then
        continue
      fi
      printf '%s %s %s\n' "$is_running" "$name" "$data"
    done)
  fi
  if [ -z "$found" ]; then
    made=$(relay_made)
    mine=$(printf '%s\n' "$made" | awk -v owner="$namespace" 'NF > 0 && $2 == owner { print $1 }' |
      head -n 3 | tr '\n' ' ' | sed 's/ $//; s/ /, /g')
    [ -z "$mine" ] ||
      fail "A Relay made what's on this machine ($mine, perhaps more), but its container is gone, as when Coolify stops one. To move Kiln under it, name the volume that holds its data with --data-volume; \`docker volume ls\` lists them. To restore Kiln beside it as a Relay of its own, give it a --namespace of its own."
    # Without a namespace given, what a namespaced Relay made may be what
    # Kiln should move under, with its --namespace left off by mistake.
    if [ -z "$namespace" ]; then
      others=$(printf '%s\n' "$made" | awk '$2 != "" { print $2 }' | sort -u | tr '\n' ' ' | sed 's/ $//; s/ /, /g')
      [ -z "$others" ] ||
        fail "What's on this machine was made by a Relay with the namespace $others, and its container isn't here to read. To move Kiln under that Relay, run this again with --namespace giving its namespace and --data-volume naming the volume that holds its data; \`docker volume ls\` lists them. To restore Kiln beside it as a Relay of its own, give it a --namespace of its own."
    fi
    return 0
  fi
  log "Relays here: $found"
  running=$(printf '%s\n' "$found" | awk '$1 == "true" { print $2 }' | tr '\n' ' ' | sed 's/ $//')
  [ -z "$running" ] ||
    fail "The Relay $running is running here. To move Kiln under it, stop it first (in Coolify, stop its resource), then run this again. To restore Kiln beside it as a Relay of its own, give it a --namespace of its own."
  if [ "$(printf '%s\n' "$found" | wc -l)" -gt 1 ]; then
    fail "There are several stopped Relays here: $(printf '%s\n' "$found" | awk '{ printf "%s%s (volume %s)", (NR > 1 ? ", " : ""), $2, $3 }'). Name the volume of the one Kiln moves under with --data-volume."
  fi
  # shellcheck disable=SC2086 # its fields
  set -- $found
  say "  The Relay $2 is stopped here, with its data in the volume $3."
  say "  Kiln can run under it from now on, keeping its Apps, databases"
  say "  and routes."
  asked=1
  confirm "Move Kiln under it?" ||
    fail "Run this again with --data-volume naming the Relay's volume, or add --yes to use $3."
  volume=$3
  old_relay=$2
  move=1
}

# Takes from the Relay that ran here what it was started with and this
# install would otherwise set afresh, unless an option gave it: where players
# connect to game servers, the SFTP port, and its memory settings. Its
# namespace names what it made, so it must be this install's. Without its
# container, as once Coolify removed it, none of that can be read, so the
# operator is asked to give them.
take_relay_settings() {
  if [ "$move" -eq 1 ] && [ -z "$old_relay" ]; then
    # Publishing it where it wasn't would open a port, and not publishing it
    # where it was would break it, so this takes neither on a guess.
    [ "$sftp_given" -eq 1 ] ||
      fail "The Relay that ran on $volume isn't here anymore, so this can't read whether it published SFTP, or where. Run this again with --sftp-port giving the host port it had (2022 unless it was changed, or ADDRESS:PORT if it was on one address), or --sftp-port none if it didn't publish SFTP."
    say "  The Relay that ran on $volume isn't here anymore, so this can't"
    say "  read what it was started with. Give the same as it had:"
    say "  --namespace (its KILN_RELAY_RESOURCE_NAMESPACE, which names what"
    say "  it runs), --game-host, and its memory settings with --env."
    say "  Coolify shows them in the Relay resource's settings."
    asked=1
    confirm "Go on with the options given?" ||
      fail "Run this again with the Relay's settings, and --yes to go on without asking."
    return 0
  fi
  [ -n "$old_relay" ] || return 0
  old_env=$(dk inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$old_relay" 2>/dev/null || true)
  old_namespace=$(old_setting KILN_RELAY_RESOURCE_NAMESPACE)
  if [ "$old_namespace" != "$namespace" ]; then
    if [ -n "$old_namespace" ]; then
      fail "$old_relay ran with KILN_RELAY_RESOURCE_NAMESPACE=$old_namespace, which names what it runs. Run this again with --namespace $old_namespace."
    fi
    fail "$old_relay ran without KILN_RELAY_RESOURCE_NAMESPACE, which names what it runs. Run this again without --namespace."
  fi
  if [ -z "$game_host" ]; then
    # What it advertised its game servers at: its game host, else its host.
    game_host=$(old_setting KILN_RELAY_GAME_HOST)
    [ -n "$game_host" ] || game_host=$(old_setting KILN_RELAY_HOST)
    [ -z "$game_host" ] || taken="${taken:+$taken, }game host $game_host"
  fi
  # Not with --sftp-port none, which publishes nothing to take an address for.
  if [ -n "$sftp_publish" ] && { [ "$sftp_given" -eq 0 ] || [ "$sftp_bind_given" -eq 0 ]; }; then
    inside=$(old_setting KILN_RELAY_SFTP_PORT)
    # Its first binding, as "port address"; the address is empty for all.
    binding=$(dk inspect --format "{{range \$port, \$bindings := .HostConfig.PortBindings}}{{if eq \$port \"${inside:-2022}/tcp\"}}{{range \$bindings}}{{.HostPort}} {{.HostIp}};{{end}}{{end}}{{end}}" \
      "$old_relay" 2>/dev/null | cut -d ';' -f 1)
    published=${binding%% *}
    case "$published" in
      "")
        # It kept SFTP inside, so moving it opens no port for it.
        if [ "$sftp_given" -eq 0 ]; then
          sftp_publish=""
          taken="${taken:+$taken, }SFTP unpublished, as it was (--sftp-port publishes it)"
        fi
        ;;
      *[!0-9]*) ;;
      *)
        [ "$sftp_given" -eq 1 ] || sftp_port=$published
        # One published on a single address, such as 127.0.0.1, stays there
        # rather than opening on every address, whatever port it's given.
        if [ "$sftp_bind_given" -eq 0 ]; then
          case "${binding#* }" in
            "") ;;
            *:*) sftp_bind="[${binding#* }]" ;;
            *) sftp_bind=${binding#* } ;;
          esac
        fi
        if [ "$sftp_given" -eq 0 ] || [ -n "$sftp_bind" ]; then
          taken="${taken:+$taken, }SFTP port ${sftp_bind:+$sftp_bind:}$sftp_port"
        fi
        ;;
    esac
  fi
  for setting in KILN_RELAY_RESERVED_MEMORY KILN_RELAY_WORKLOAD_MEMORY_LIMIT; do
    value=$(old_setting "$setting")
    if [ -n "$value" ] && ! has_setting "$setting"; then
      add_setting "$setting" "$value"
      taken="${taken:+$taken, }$setting"
    fi
  done
  old_env=""
  [ -z "$taken" ] || say "  From $old_relay: $taken."
  [ -z "$taken" ] || asked=1
}

# A Relay that ran on the volume must never start again once its data is
# Kiln's Relay's, and one Docker restarts would with it, should this stop
# partway. So each of them loses its restart policy before anything changes,
# and this stops if Docker can't say it has. The log keeps what it was, for
# going back.
hold_old_relay() {
  held=$(dk ps --all --filter "volume=$volume" --filter label=io.kiln.component=relay \
    --format '{{.Names}}' 2>>"$log_file") ||
    fail "Docker couldn't list what ran on the volume $volume, so nothing keeps an old Relay from starting on it again. Run this again."
  for name in $held; do
    old_restart=$(dk inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$name" 2>>"$log_file") ||
      fail "Docker couldn't say whether it starts $name again, on the same data as Kiln's Relay. Run \`docker update --restart no $name\`, or remove it, then run this again."
    log "$name had the restart policy ${old_restart:-no}"
    case "$old_restart" in "" | no) continue ;; esac
    dk update --restart no "$name" >>"$log_file" 2>&1 || true
    [ "$(dk inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$name" 2>/dev/null || true)" = "no" ] ||
      fail "Docker would start $name again, on the same data as Kiln's Relay, and that couldn't be turned off. Run \`docker update --restart no $name\`, or remove it, then run this again."
    say "  $name no longer starts with Docker ${dim}(it had the restart policy $old_restart)$reset"
  done
}

# A setting the Relay that ran here was started with.
old_setting() {
  printf '%s\n' "$old_env" | sed -n "s/^$1=//p" | head -n 1
}

# Which proxy gives Kiln HTTPS: Coolify's on a Coolify server, otherwise
# Traefik on ports 80 and 443 when they're free.
choose_proxy() {
  case "$proxy" in
    traefik) return 0 ;;
    coolify | none)
      if [ "$move" -eq 1 ]; then
        say "  With --proxy $proxy, nothing serves this machine's App domains:"
        say "  only Kiln's own Traefik (--proxy traefik) does."
        asked=1
      fi
      return 0
      ;;
    "") ;;
    *) fail "--proxy must be traefik, coolify, or none." ;;
  esac
  if docker_reachable &&
    [ "$(dk inspect --format '{{.State.Running}}' coolify-proxy 2>/dev/null)" = "true" ]; then
    # Coolify's proxy would route Kiln alone, leaving the Relay's Apps on no
    # domain, so this is the operator's choice to make. Moving, it holds the
    # ports Kiln's Traefik needs, so the stats report a port conflict.
    [ "$move" -eq 0 ] || {
      telemetry_step="port-check"
      fail "Coolify's proxy is running. This machine's App domains are served only through Kiln's own Traefik, on ports 80 and 443: stop Coolify's proxy from Coolify's Proxy page (Coolify starts it again if it's stopped any other way), then run this again with --proxy traefik. To keep Coolify's proxy, which then serves Kiln but none of the App domains, run it with --proxy coolify."
    }
    proxy=coolify
    say "  Coolify is running here, so Kiln will use its proxy."
    asked=1
    return 0
  fi
  owner=$(web_ports_owner)
  if [ -z "$owner" ]; then
    proxy=traefik
    return 0
  fi
  log "ports 80/443 are used by: $owner"
  say "  Port 80 or 443 is already in use by $owner,"
  say "  so Kiln can't set up HTTPS."
  [ "$move" -eq 0 ] || say "  Nothing will serve this machine's App domains either."
  asked=1
  # Declined, this stops before check_ports, so it names the port check
  # itself rather than leaving the stats at preflight.
  confirm "Use http://$address:$port instead?" || {
    telemetry_step="port-check"
    fail "Free ports 80 and 443, then run this again."
  }
  proxy=none
}

# The address people will open Kiln at: what they type, or this machine's IP.
# With a proxy that's https, without a port; without one, Kiln's own port.
choose_url() {
  [ -z "$url" ] || return 0
  case "$proxy" in
    traefik) default="https://$address" ;;
    *) default="http://$address:$port" ;;
  esac
  if [ "$assume_yes" -eq 1 ] || ! has_terminal; then
    url=$default
    return 0
  fi
  asked=1
  printf '  Kiln will open at %s%s%s\n' "$bold" "$default" "$reset" >/dev/tty
  while :; do
    ask "Press Enter, or type a domain you've pointed here:" ""
    case "$answer" in
      "") url=$default; break ;;
      http://* | https://*) url=$answer; break ;;
    esac
    if points_here "$answer"; then
      if [ "$proxy" = "none" ]; then
        url="http://$answer:$port"
      else
        url="https://$answer"
      fi
      break
    fi
    printf '  %s%s doesn'"'"'t point to %s yet.%s\n' "$dim" "$answer" "$address" "$reset" >/dev/tty
  done
  log "url: $url"
}

# Waits for Kiln's address to answer over HTTPS with a valid certificate,
# which the proxy gets from Let's Encrypt once Hearth is up.
wait_https() {
  insecure=""
  # A test directory's certificates aren't trusted.
  [ -z "${KILN_ACME_CA_SERVER:-}" ] || insecure="-k"
  deadline=$(($(now) + 180))
  until curl -fsS $insecure --max-time 5 -o /dev/null "$url/" 2>/dev/null; do
    if [ "$(now)" -ge "$deadline" ]; then
      curl -sS $insecure --max-time 5 -o /dev/null "$url/" || true
      stop "HTTPS isn't working yet."
    fi
    sleep 3
  done
}

# -------------------------------------------------------------------- CLI

# This machine's CLI build, as releases name it, or nothing. A shell under
# Rosetta reports x86_64 on Apple silicon, which has its own build.
cli_platform() {
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) return 0 ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) return 0 ;;
  esac
  if [ "$os" = "darwin" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null)" = "1" ]; then
    arch=arm64
  fi
  printf '%s-%s' "$os" "$arch"
}

# Where the CLI goes: a directory root's PATH has, else the user's own, so
# `kiln update` can replace it without sudo.
cli_directory() {
  if [ "$(id -u)" -eq 0 ]; then
    printf '/usr/local/bin'
  else
    printf '%s/.local/bin' "$HOME"
  fi
}

# Asks GitHub for releases, into $cli_work/answer, and prints the HTTP
# status: 000 when GitHub didn't answer.
github_releases() {
  curl -sSL --max-time 30 -H 'Accept: application/vnd.github+json' \
    -o "$cli_work/answer" -w '%{http_code}' \
    "https://api.github.com/repos/$repository/$1" 2>>"$log_file" || true
}

# The CLI builds for this machine in GitHub's answer, one line each: tag,
# whether it's a prerelease, size, SHA-256 digest, and URL. Every key starts
# a line first, so this doesn't depend on how GitHub lays out its JSON.
cli_builds() {
  tr '\n' ' ' <"$cli_work/answer" | awk '{ gsub(/"[a-z_]+"[ ]*:/, "\n&"); print }' |
    awk -v platform="$cli_platform" '
      function value(line) {
        sub(/^"[a-z_]+"[ ]*:[ ]*/, "", line)
        if (line ~ /^"/) { line = substr(line, 2); sub(/".*$/, "", line) }
        else sub(/[^a-z0-9]+.*$/, "", line)
        return line
      }
      /^"tag_name"/ { tag = value($0) }
      /^"draft"/ { draft = value($0) }
      /^"prerelease"/ { prerelease = value($0) }
      /^"name"/ { name = value($0); size = ""; digest = "" }
      /^"size"/ { size = value($0) }
      /^"digest"/ { digest = value($0) }
      /^"browser_download_url"/ {
        if (draft == "false" && name == "kiln-" tag "-" platform)
          print tag, prerelease, size, digest, value($0)
      }
    '
}

# Picks the newest stable CLI, or with --nightly the newest nightly. Until
# Kiln's first stable release, the newest nightly stands in for it, as the
# images' `latest` tag does. A release can be up before its CLI builds
# are, so it's the newest one with this machine's build.
find_cli() {
  status=404
  [ "$channel" != "latest" ] || status=$(github_releases releases/latest)
  nightly=false
  if [ "$status" = 404 ]; then
    nightly=true
    status=$(github_releases 'releases?per_page=100')
  fi
  log "GitHub answered HTTP $status"
  case "$status" in
    200) ;;
    403 | 429) stop "GitHub is limiting requests from this address. Try again in an hour." ;;
    000) stop "Couldn't reach GitHub. Check this computer is online." ;;
    *) stop "GitHub didn't list Kiln's releases (HTTP $status). Try again later." ;;
  esac
  release=$(cli_builds | awk -v nightly="$nightly" '
    $2 == nightly && $1 ~ /^v[0-9]+\.[0-9]+\.[0-9]+(-nightly\.[0-9]+\.[0-9]+)?$/ &&
      ($1 ~ /-nightly\./) == (nightly == "true") { print; exit }
  ')
  [ -n "$release" ] ||
    stop "There's no CLI for $cli_platform in the newest release yet. Try again in a few minutes."
  # shellcheck disable=SC2086 # the release's fields
  set -- $release
  case "$3" in "" | *[!0-9]*) stop "GitHub listed the CLI without its size." ;; esac
  printf '%s\n' "$4" | grep -Eq '^sha256:[0-9a-f]{64}$' ||
    stop "GitHub listed the CLI without its SHA-256 digest."
  [ "$5" = "https://github.com/$repository/releases/download/$1/kiln-$1-$cli_platform" ] ||
    stop "GitHub listed the CLI at an unexpected address."
  printf '%s\n' "$release" >"$cli_work/release"
  log "release: $release"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | awk '{ print $NF }'
  else
    stop "Checking the CLI needs sha256sum, shasum, or openssl."
  fi
}

# How much of the CLI has arrived, as a bar.
cli_progress() {
  [ -f "$cli_work/kiln" ] || return 0
  progress_bar "$(wc -c <"$cli_work/kiln" | tr -d ' ')" "$cli_size"
}

# Downloads the CLI and checks it's the build GitHub listed, and that it runs
# here and is the version it should be.
download_cli() {
  curl -fsSL --max-time 600 -o "$cli_work/kiln" "$cli_url" ||
    stop "Couldn't download the CLI. Check this computer can reach github.com."
  [ "$(wc -c <"$cli_work/kiln" | tr -d ' ')" = "$cli_size" ] &&
    [ "sha256:$(sha256_of "$cli_work/kiln")" = "$cli_digest" ] ||
    stop "The CLI didn't download intact. Run this again."
  chmod 755 "$cli_work/kiln"
  reported=$("$cli_work/kiln" --version 2>&1) ||
    stop "The CLI doesn't run on this computer: $reported"
  [ "$reported" = "kiln $cli_version" ] ||
    stop "The CLI reports \"$reported\", not kiln $cli_version."
}

# Into place in one step, so a `kiln` running meanwhile keeps working. A
# link there goes first: mv would follow one to a directory, and `kiln
# update` replaces the file a link points to, which may need sudo.
place_cli() {
  [ ! -L "$cli_dir/kiln" ] || rm -f "$cli_dir/kiln"
  mv -f "$cli_work/kiln" "$cli_dir/kiln" ||
    stop "Couldn't install the CLI into $cli_dir."
}

# Whether release version $1 is newer than $2, ordered as Kiln orders them:
# by number, then a stable release after its nightlies, then the newer
# nightly.
newer_version() {
  awk -v left="$1" -v right="$2" '
    function key(version,   part, count, rank) {
      count = split(version, part, "[.-]")
      rank = count == 3 ? 2 : count == 6 ? 1 : 0
      return sprintf("%010d%010d%010d%d%010d%010d", part[1], part[2], part[3], rank, part[5], part[6])
    }
    BEGIN { exit !(key(left) > key(right)) }
  '
}

# The version of the CLI already in $cli_dir, or nothing. Only a binary of
# its own counts, not a link to one elsewhere.
installed_cli() {
  [ -f "$cli_dir/kiln" ] && [ ! -L "$cli_dir/kiln" ] && [ -x "$cli_dir/kiln" ] || return 0
  "$cli_dir/kiln" --version 2>/dev/null | sed -n 's/^kiln //p' | head -n 1 |
    grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-nightly\.[0-9]+(\.[0-9]+)?)?$' || true
}

# Use the selected binary even when another kiln comes first on PATH.
install_skill() {
  telemetry_step="skill-install"
  if [ "$skill_global" -eq 1 ]; then
    "$1" skill install --global </dev/null
  else
    "$1" skill install </dev/null
  fi
}

install_cli() {
  cli_platform=$(cli_platform)
  [ -n "$cli_platform" ] ||
    fail "Kiln's CLI runs on Linux and macOS (x64 or ARM64), not $(uname -sm). On Windows, download kiln.exe from https://github.com/$repository/releases"
  # Its Linux builds need glibc, which musl systems such as Alpine don't have.
  case "$cli_platform" in
    linux-*)
      getconf GNU_LIBC_VERSION >/dev/null 2>&1 ||
        fail "Kiln's CLI needs glibc, which this system doesn't have (as on Alpine)."
      ;;
  esac
  command -v curl >/dev/null 2>&1 || fail "Installing the CLI needs curl."
  if [ "$mode" = "skill" ]; then
    cli_work=$(mktemp -d "${TMPDIR:-/tmp}/kiln-skill.XXXXXX") ||
      fail "Could not create a temporary directory for the CLI."
  else
    cli_dir=$(cli_directory)
    log "cli: $cli_platform into $cli_dir"
    mkdir -p "$cli_dir" 2>/dev/null && [ -w "$cli_dir" ] ||
      fail "Can't write to $cli_dir. Run this again as root, or as its owner."
    if [ -d "$cli_dir/kiln" ] && [ ! -L "$cli_dir/kiln" ]; then
      fail "$cli_dir/kiln is a directory. Move it, then run this again."
    fi
    # Beside where it goes, so moving it there can't be a copy across disks.
    cli_work=$(mktemp -d "$cli_dir/.kiln-install.XXXXXX") ||
      fail "Can't write to $cli_dir."
  fi

  step "Finding the newest CLI" find_cli
  # shellcheck disable=SC2046 # the release's fields
  set -- $(cat "$cli_work/release")
  cli_version=${1#v} cli_size=$3 cli_digest=$4 cli_url=$5

  # Skill-only installs use the verified release without touching the user's CLI.
  if [ "$mode" = "skill" ]; then
    step_progress=cli_progress
    step "Downloading the CLI" download_cli
    install_skill "$cli_work/kiln"
    return
  fi

  # A newer CLI stays, such as a nightly when this found a stable release.
  installed=$(installed_cli)
  if [ "$installed" = "$cli_version" ]; then
    say ""
    say "  ${green}${bold}Kiln CLI $cli_version$reset is already installed in $cli_dir."
  elif [ -n "$installed" ] && newer_version "$installed" "$cli_version"; then
    say ""
    say "  ${green}${bold}Kiln CLI $installed$reset is already installed in $cli_dir."
    say "  It's newer than $cli_version, so it stays. To install that"
    say "  version instead, delete $cli_dir/kiln and run this again."
  else
    step_progress=cli_progress
    step "Downloading the CLI" download_cli
    step "Installing the CLI" place_cli
    say ""
    say "  ${green}${bold}Kiln CLI $cli_version is ready$reset ${dim}in $(duration $(($(now) - started_at)))$reset"
  fi
  say ""

  # The kiln this shell finds first, if not this one.
  case ":$PATH:" in
    *":$cli_dir:"*)
      found=$(command -v kiln 2>/dev/null || true)
      if [ -n "$found" ] && [ "$found" != "$cli_dir/kiln" ]; then
        say "  ${dim}Another kiln comes first on your PATH: $found$reset"
        say "  ${dim}Remove it to use this one.$reset"
        say ""
      fi
      ;;
    *)
      # shellcheck disable=SC2088 # shown, not expanded
      case "${SHELL:-}" in
        */zsh) profile="~/.zshrc" ;;
        */bash)
          profile="~/.bashrc"
          # macOS's Terminal starts bash as a login shell, which reads the
          # first of these it finds and not ~/.bashrc.
          if [ "$(uname -s)" = "Darwin" ]; then
            profile="~/.bash_profile"
            for file in .bash_profile .bash_login .profile; do
              if [ -f "$HOME/$file" ]; then
                profile="~/$file"
                break
              fi
            done
          fi
          ;;
        *) profile="your shell's profile" ;;
      esac
      say "  $cli_dir isn't on your PATH yet. Add this line to $profile,"
      say "  then open a new terminal:"
      say "  $arrow ${bold}export PATH=\"$cli_dir:\$PATH\"$reset"
      say ""
      ;;
  esac
  if [ -n "$url" ]; then
    say "  Sign in to $url:"
    say "  $arrow ${bold}kiln login $url$reset"
  else
    say "  Sign in with your Kiln's address:"
    say "  $arrow ${bold}kiln login https://kiln.example.com$reset"
  fi
  say ""
  if [ "$skill" -eq 1 ]; then
    install_skill "$cli_dir/kiln"
  else
    say "  Run kiln about for help or kiln skill install in your project for coding agents."
  fi
  say "  ${dim}Update it later with kiln update. Install log: $log_file$reset"
  say ""
}

# ------------------------------------------------------------------- main

if [ "$mode" = "cli" ] || [ "$mode" = "skill" ]; then
  if [ "$mode" = "skill" ]; then logo "Install the agent skill"; else logo "Install the CLI"; fi
  telemetry_begin
  install_cli
  exit 0
fi
refuse_unasked_docker
if [ "$mode" = "node" ]; then logo "Add this machine"; else logo "Install"; fi
telemetry_begin

plan_docker
# A stopped Docker starts first, so a rerun still finds what's installed.
if [ "$docker_stopped" -eq 1 ]; then
  say ""
  step "Starting Docker" start_docker
  docker_reachable || fail "Docker didn't start."
  docker_started=1
  say ""
  asked=0
fi
address=$(public_ip)
[ -n "$address" ] || address="localhost"
log "public address: $address"

# A Relay added with --node has the name Kiln's own Relay takes.
if [ -n "$restore" ] && docker_reachable &&
  ! dk container inspect "$hearth" >/dev/null 2>&1 &&
  [ -n "$(plain_relays | awk -v name="$container" '$2 == name')" ]; then
  fail "The Relay $container here isn't Kiln's own, and Kiln's Relay takes its name. To move Kiln under it, stop and rename it, which keeps its volume and its settings for this to read: \`docker stop $container && docker rename $container $container-old\`. Then run this again."
fi
if [ -n "$restore" ] && docker_reachable &&
  { dk container inspect "$container" || dk container inspect "$hearth"; } >/dev/null 2>&1; then
  fail "Kiln is already on this machine. Run this without --restore to start it and see how it's doing. To put a backup back into it, see https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#restoring-on-the-same-machine."
fi

# A Relay container that never started, left by an install that failed
# before it could, isn't a Relay; its volume, if any, stays. Removed by the
# ID inspected, and not forced, so Docker refuses if another install
# started it meanwhile.
if docker_reachable; then
  unstarted=$(dk inspect --format '{{if eq .State.Status "created"}}{{.Id}}{{end}}' "$container" 2>/dev/null || true)
  if [ -n "$unstarted" ]; then
    log "removing $container, which never started"
    dk rm "$unstarted" >/dev/null 2>&1 || true
  fi
fi

# Already here: the Relay starts afresh from the downloaded image, keeping
# its settings and data, so running this again updates and restarts it.
# Then it joins Kiln, or this says where it's at.
if docker_reachable && dk container inspect "$container" >/dev/null 2>&1; then
  rerun=1
  say "  A Relay is already installed here. It restarts with this"
  say "  release, keeping its settings and data."
  if [ -n "$settings" ] || [ -n "$data_volume" ]; then
    say "  --env and --data-volume apply only when installing, so they"
    say "  change nothing here. To change a setting, recreate the Relay's"
    say "  container: see https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#settings"
  fi
  # Telemetry turned off now can't reach the running Relay's settings either.
  if [ -n "$do_not_track" ]; then
    relay_dnt=$(dk inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" 2>/dev/null |
      sed -n 's/^DO_NOT_TRACK=//p' | head -n 1)
    case "$(telemetry_value "$relay_dnt")" in
      "" | 0 | false)
        say "  This Relay was installed with telemetry on, and keeps it. To"
        say "  turn it off, set DO_NOT_TRACK=1 on the Relay's container: see"
        say "  https://github.com/kiln-site/kiln/blob/main/docs/telemetry.md"
        ;;
    esac
  fi
  say ""
  refresh_relay
  if [ -n "$join" ]; then
    [ "$(dk inspect --format '{{.State.Running}}' "$container" 2>/dev/null)" = "true" ] ||
      fail "A Relay is installed here but stopped. Start it with \`docker start $container\`, then run this again."
    dk exec "$container" kiln-relay pair join --check >/dev/null 2>&1 ||
      fail "This Relay is older than joining needs. Update it, or pair it by hand: run \`docker exec $container kiln-relay pair create\` and paste the link into Hearth's Pairing link tab."
    join_output=$(mktemp)
    dk exec "$container" kiln-relay pair join "$join" >"$join_output" 2>&1 &
    join_hearth
    exit 0
  fi
  if [ "$mode" = "node" ]; then
    say ""
    say "  A new invitation to pair it (it expires in 15 minutes):"
    say ""
    dk exec "$container" kiln-relay pair create 2>>"$log_file"
    exit 0
  fi
  say ""
  platform_status=$(dk exec "$container" kiln-relay platform status 2>>"$log_file" || true)
  [ -z "$platform_status" ] || printf '%s\n' "$platform_status" | sed 's/^/  /'
  read_installation_id "$platform_status"
  setup=$(dk exec "$container" kiln-relay platform setup-url 2>>"$log_file" || true)
  if [ -n "$setup" ]; then
    say ""
    say "  If you haven't created your account yet:"
    say "  $arrow $bold$setup$reset"
  fi
  say ""
  exit 0
fi

if [ -n "$restore" ] || [ -n "$data_volume" ]; then
  find_relay_data
  take_relay_settings
fi

if [ "$mode" = "node" ]; then
  # Joining, Hearth's Add Relay dialog already asked, and filled in
  # --relay-host when someone changed it.
  if [ -z "$relay_host" ] && [ -z "$join" ]; then
    if [ "$assume_yes" -eq 0 ] && has_terminal; then asked=1; fi
    ask "Address Kiln will reach this machine at [$address]:" ""
    relay_host=$answer
  fi
  [ -n "$relay_host" ] || relay_host=$address
  choose_node_proxy
else
  choose_proxy
  choose_url
  case "$url" in
    http://* | https://*) ;;
    *) fail "The address must start with http:// or https://" ;;
  esac
  # Moving under a Relay here, the Relay's own key usually opens the backup,
  # so the code is asked for only if the restore finds it doesn't.
  if [ -n "$restore" ] && [ "$move" -eq 0 ]; then ask_recovery_code; fi
  recovery_code=${recovery_code:-${KILN_RECOVERY_CODE:-}}
fi
[ "$asked" -eq 0 ] || say ""

if [ "$docker_missing" -eq 1 ]; then
  step "Installing Docker" install_docker
  docker_installed=1
  step "Starting Docker" start_docker
  docker_reachable || fail "Docker didn't start."
fi
step "Checking Docker" check_docker
check_memory
check_ports
step_progress=pull_progress
step "Downloading Kiln" pull_relay

# A Relay release that can't connect to Kiln itself chooses again, as it
# would have without this.
if [ "$public_route" = "check" ] && ! relay_feature control-dial; then
  log "this Relay can't connect to Kiln itself"
  connects_itself=0
  proxy=""
  public_route=""
  choose_node_proxy
  check_ports
fi

# Behind Traefik at an IP address, the Relay needs a release that gets a
# certificate for one; an older one is reached at port 4100, as before.
if [ "$mode" = "node" ] && [ "$proxy" = "traefik" ] && [ -z "$stored" ]; then
  case "$relay_host" in
    *[!0-9.]*) ;;
    *)
      if ! relay_feature ip-certificates; then
        log "this Relay release can't get a certificate for an address"
        telemetry_step="port-check"
        owner=$(port_owner 4100)
        [ -z "$owner" ] ||
          fail "Port 4100 is in use by $owner, and a Relay needs it for Kiln to reach it."
        say ""
        say "  This Relay version can't get HTTPS for an address yet, so"
        say "  Kiln will reach it at port 4100."
        proxy=none
      fi
      ;;
  esac
fi

if [ "$mode" = "node" ]; then
  volume_created=0
  dk volume inspect "$volume" >/dev/null 2>&1 || volume_created=1
  if [ -n "$settings" ]; then
    make_settings_dir
    write_settings_file
  fi
  step "Starting the Relay" start_node_relay
  # Kiln can't reach a Relay behind Traefik until Traefik has its
  # certificate, so it joins only then.
  # A Relay whose data already chose Traefik is checked only with curl.
  if [ "$proxy" = "traefik" ] && command -v curl >/dev/null 2>&1; then
    step_soft=1
    step "Turning on HTTPS" wait_relay_https || use_direct_port
  fi
  # A Relay release older than joining starts fine but ignores the link,
  # so it's asked first and falls back to an invitation to paste.
  if [ -n "$join" ] && ! dk exec "$container" kiln-relay pair join --check >/dev/null 2>&1; then
    log "this Relay can't join; printing an invitation instead"
    join=""
    say ""
    say "  This Relay version can't join by itself yet."
  fi
fi

if [ "$mode" = "node" ] && [ -n "$join" ]; then
  if [ "$proxy" = "traefik" ]; then
    join_output=$(mktemp)
    dk exec "$container" kiln-relay pair join "$join" >"$join_output" 2>&1 &
  fi
  join_hearth
  exit 0
fi

if [ "$mode" = "node" ]; then
  paired=$(dk exec "$container" kiln-relay pair create 2>>"$log_file" || true)
  # Not the invitation itself: it grants full access to this Relay.
  log "$(printf '%s\n' "$paired" | grep -v '^kiln-relay://' || true)"
  invitation=$(printf '%s\n' "$paired" | grep '^kiln-relay://' | head -n 1 || true)
  [ -n "$invitation" ] ||
    fail "The Relay started, but couldn't make an invitation."
  say ""
  say "  ${green}Ready in $(duration $(($(now) - started_at))).$reset In Kiln, open Relays, choose"
  say "  Add Relay, and paste this (it expires in 15 minutes):"
  say ""
  say "  $invitation"
  say ""
  [ -z "$setting_names" ] || say "  ${dim}The Relay's container has these settings: $setting_names$reset"
  [ -z "$setting_names" ] || say ""
  host_files_note
  say "  ${dim}Install log: $log_file$reset"
  say ""
  exit 0
fi

if [ -n "$restore" ]; then
  [ "$move" -eq 0 ] || hold_old_relay
  if [ "$move" -eq 1 ] && [ -z "$recovery_code" ]; then
    step_soft=1
    if ! step "Restoring the backup" restore_backup; then
      if ! restore_wanted_code; then
        reason=$(tail -n +"$((step_log_start + 1))" "$log_file" | sed -n 's/^kiln: //p' | tail -n 1)
        [ -n "$reason" ] || reason="Restoring the backup didn't finish."
        fail "$reason"
      fi
      say ""
      say "  The Relay's own key doesn't open this backup, so restoring"
      say "  it needs Kiln's recovery code."
      ask_recovery_code
      say ""
      step "Restoring the backup" restore_backup
    fi
  else
    step "Restoring the backup" restore_backup
  fi
  make_settings_dir
  step "Reading Hearth's settings" read_hearth_settings
fi
if [ -n "$restore" ] || [ -n "$settings" ]; then
  make_settings_dir
  write_settings_file
fi
step "Starting Kiln's Relay" start_platform_relay
# The container has them now; the file goes.
[ -z "$settings_dir" ] || rm -rf "$settings_dir"
step "Setting up the database" wait_healthy "$database" 600
step "Starting Kiln" wait_healthy "$hearth" 900
https_ok=1
case "$url" in
  https://*)
    if command -v curl >/dev/null 2>&1 && [ "$proxy" != "none" ]; then
      # Kiln works without it, at its own port; the proxy keeps trying.
      step_soft=1
      step "Turning on HTTPS" wait_https || https_ok=0
    fi
    ;;
esac
telemetry_step="setup"
installation_id_lookup=1

if [ -n "$restore" ] && [ "$move" -eq 1 ]; then
  say ""
  say "  ${green}${bold}Kiln runs under this machine's Relay$reset ${dim}in $(duration $(($(now) - started_at)))$reset"
  say ""
  say "  Everyone signs in again:"
  say "  $arrow $bold$url$reset"
  say ""
  if [ -n "$old_relay" ]; then
    say "  Never start $old_relay again, in Coolify or anywhere: it"
    say "  would be a second Relay on the same data, in $volume."
  else
    say "  Never start the Relay that ran on $volume before again, in"
    say "  Coolify or anywhere: it would be a second Relay on the same data."
  fi
  say "  To clean up what ran Kiln before, or to go back, see"
  say "  ${dim}https://github.com/kiln-site/kiln/blob/main/docs/self-hosting.md#moving-under-a-platform-relay$reset"
  say ""
elif [ -n "$restore" ]; then
  say ""
  say "  ${green}${bold}Kiln is restored$reset ${dim}in $(duration $(($(now) - started_at)))$reset"
  say ""
  say "  Sign in as before:"
  say "  $arrow $bold$url$reset"
  say ""
  say "  Keep the old machine off: it would be this same Kiln."
  say ""
else
  setup=$(dk exec "$container" kiln-relay platform setup-url 2>>"$log_file" || true)
  [ -n "$setup" ] || fail "Kiln started, but didn't give a setup link."
  log "setup link printed"
  say ""
  say "  ${green}${bold}Kiln is ready$reset ${dim}in $(duration $(($(now) - started_at)))$reset"
  say ""
  say "  Open this link to create your account:"
  say "  $arrow $bold$setup$reset"
  say ""
fi
if [ "$https_ok" -eq 0 ]; then
  say "  ${dim}HTTPS can take a few minutes. Until then Kiln is at$reset"
  say "  ${dim}http://$address:$port$reset"
  say ""
fi
if [ -n "$setting_names" ]; then
  say "  ${dim}The Relay's container has these settings: $setting_names$reset"
  say ""
fi
host_files_note
say "  ${dim}Install log: $log_file$reset"
say ""
}

main "$@"
