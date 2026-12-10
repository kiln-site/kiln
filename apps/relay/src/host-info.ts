/**
 * What kind of machine the Relay runs on, so Kiln's maintainers know what to
 * support: the host's operating system and architecture, the Docker that
 * runs it, the machine's size, and how the Relay is set up.
 *
 * It's one gauge whose attributes say it all, rather than resource
 * attributes: the telemetry layer is built before the Relay asks Docker
 * anything, and Docker answers for the host, which the Relay's container
 * can't see for itself. Every attribute is an enum, a version, a boolean, or
 * a bucket, never a name, address, or path; Docker's free text is reduced to
 * a known value or `other`.
 */
import { stat } from "node:fs/promises"
import { arch } from "node:os"

import { Effect, Metric, Option } from "effect"

import type { RelayConfig } from "./config.js"
import type { DockerEngine } from "./docker-engine.js"
import type { RelayUpdateChannel } from "./system-updates.js"

const refreshInterval = "1 hour"
// Until Docker first answers, which it does within seconds of a start.
const retryInterval = "1 minute"

const hostInfo = Metric.gauge("relay.host.info", {
  description:
    "1 for what the Relay's host is now, in its attributes; 0 for what it was before a change",
  attributes: { unit: "1" },
})

type DockerInfo = Effect.Success<ReturnType<DockerEngine["info"]>>
type DockerVersion = Effect.Success<ReturnType<DockerEngine["version"]>>

/**
 * Reports the host now and every hour, as Docker or the Relay's setup can
 * change without a restart. A change sets the series it replaces to 0, as a
 * gauge's series is exported for as long as the Relay runs.
 */
export function reportHostInfo(
  relayId: () => string,
  engine: DockerEngine,
  config: Pick<RelayConfig, "hostRootDirectory" | "mode">,
  updateChannel: Effect.Effect<RelayUpdateChannel>
): Effect.Effect<never> {
  let reported: Metric.Metric.AttributeSet | null = null
  return Effect.gen(function* () {
    const [info, version, channel, hostFiles] = yield* Effect.all(
      [
        engine.info({ timeout: 10_000 }).pipe(Effect.option),
        engine.version().pipe(Effect.option),
        updateChannel,
        hostFilesMounted(config.hostRootDirectory),
      ],
      { concurrency: "unbounded" }
    )
    if (Option.isNone(info)) return retryInterval
    const attributes: Metric.Metric.AttributeSet = {
      "relay.id": relayId(),
      ...hostAttributes(info.value, Option.getOrNull(version)),
      "relay.mode": config.mode,
      "relay.host.files_mounted": String(hostFiles),
      "relay.update.channel": channel,
    }
    if (reported && !sameAttributes(reported, attributes)) {
      yield* Metric.update(Metric.withAttributes(hostInfo, reported), 0)
    }
    yield* Metric.update(Metric.withAttributes(hostInfo, attributes), 1)
    reported = attributes
    return refreshInterval
  }).pipe(
    Effect.withTracerEnabled(false),
    Effect.flatMap((wait) => Effect.sleep(wait)),
    Effect.forever
  )
}

/** What Docker says of its host, each reduced to a small set of values. */
function hostAttributes(
  info: DockerInfo,
  version: DockerVersion | null
): Record<string, string> {
  const flavor = dockerFlavor(info, version)
  const vm = flavor === "docker_desktop" || flavor === "orbstack"
  const distribution = vm ? null : distributionName(info.OperatingSystem)
  const distributionVersion = vm ? null : versionId(info.OSVersion)
  const kernel = /^(\d+)\.(\d+)/u.exec(info.KernelVersion ?? "")
  const docker = /^\d+\.\d+(\.\d+)?/u.exec(info.ServerVersion?.trim() ?? "")
  return {
    "os.type": info.OSType === "windows" ? "windows" : "linux",
    ...(distribution ? { "os.name": distribution } : {}),
    ...(distributionVersion ? { "os.version": distributionVersion } : {}),
    "host.arch": hostArch(info.Architecture),
    "relay.host.platform": machinePlatform(info, flavor),
    ...(kernel
      ? { "relay.host.kernel.version": `${kernel[1]}.${kernel[2]}` }
      : {}),
    ...(info.CgroupVersion === "1" || info.CgroupVersion === "2"
      ? { "relay.host.cgroup.version": info.CgroupVersion }
      : {}),
    "relay.host.docker.version": docker ? docker[0] : "other",
    "relay.host.docker.flavor": flavor,
    "relay.host.docker.rootless": String(securityOptions(info).has("rootless")),
    "relay.host.cpu.count": cpuBucket(info.NCPU),
    "relay.host.memory.size": memoryBucket(info.MemTotal),
  }
}

// Docker reports the VM it runs in, and says what runs it. Only the Mac's
// Docker runs on a Mac: OrbStack is Mac-only, and Docker Desktop's label names
// its socket under the Mac's /Users.
export function dockerRunsOnMac(info: {
  readonly Labels?: ReadonlyArray<string> | null
  readonly OperatingSystem?: string
}): boolean {
  const name = info.OperatingSystem?.trim()
  if (name === "OrbStack") return true
  return (
    name === "Docker Desktop" &&
    (info.Labels ?? []).some((label) =>
      label.startsWith("com.docker.desktop.address=unix:///Users/")
    )
  )
}

type DockerFlavor =
  | "docker_desktop"
  | "orbstack"
  | "rancher_desktop"
  | "podman"
  | "wsl2"
  | "engine"

function dockerFlavor(
  info: DockerInfo,
  version: DockerVersion | null
): DockerFlavor {
  const name = info.OperatingSystem?.trim() ?? ""
  if (name === "Docker Desktop") return "docker_desktop"
  if (name === "OrbStack") return "orbstack"
  if (name.startsWith("Rancher Desktop")) return "rancher_desktop"
  if (
    (version?.Components ?? []).some((component) =>
      component.Name?.startsWith("Podman")
    )
  ) {
    return "podman"
  }
  if (onWindowsKernel(info)) return "wsl2"
  return "engine"
}

// The machine under Docker, which Docker's own OS type doesn't say: Docker
// Desktop runs Linux containers in a VM on a Mac or Windows PC too.
function machinePlatform(
  info: DockerInfo,
  flavor: DockerFlavor
): "linux" | "macos" | "windows" | "unknown" {
  if (dockerRunsOnMac(info)) return "macos"
  if (info.OSType === "windows" || onWindowsKernel(info)) return "windows"
  if (flavor === "docker_desktop" || flavor === "rancher_desktop") {
    return (info.Labels ?? []).some((label) =>
      label.startsWith("com.docker.desktop.address=npipe:")
    )
      ? "windows"
      : "unknown"
  }
  return "linux"
}

// WSL2's kernel, as Microsoft builds it.
function onWindowsKernel(info: DockerInfo): boolean {
  return /microsoft/iu.test(info.KernelVersion ?? "")
}

// Distributions by the start of their PRETTY_NAME, in the names their
// os-release IDs use.
const distributions: ReadonlyArray<readonly [RegExp, string]> = [
  [/^ubuntu\b/iu, "ubuntu"],
  [/^debian\b/iu, "debian"],
  [/^raspbian\b/iu, "raspbian"],
  [/^fedora coreos\b/iu, "fedora-coreos"],
  [/^fedora\b/iu, "fedora"],
  [/^centos\b/iu, "centos"],
  [/^rocky\b/iu, "rocky"],
  [/^almalinux\b/iu, "almalinux"],
  [/^red hat\b/iu, "rhel"],
  [/^oracle linux\b/iu, "ol"],
  [/^amazon linux\b/iu, "amzn"],
  [/^alpine\b/iu, "alpine"],
  [/^arch linux\b/iu, "arch"],
  [/^manjaro\b/iu, "manjaro"],
  [/^opensuse\b/iu, "opensuse"],
  [/^suse linux enterprise\b/iu, "sles"],
  [/^linux mint\b/iu, "linuxmint"],
  [/^pop!_os\b/iu, "pop"],
  [/^nixos\b/iu, "nixos"],
  [/^gentoo\b/iu, "gentoo"],
  [/^void\b/iu, "void"],
  [/^slackware\b/iu, "slackware"],
  [/^unraid\b/iu, "unraid"],
  [/^flatcar\b/iu, "flatcar"],
  [/^talos\b/iu, "talos"],
  [/^container-optimized os\b/iu, "cos"],
  [/^bottlerocket\b/iu, "bottlerocket"],
  [/^photon\b/iu, "photon"],
  [/^clear linux\b/iu, "clear-linux-os"],
  [/^synology\b|^dsm\b/iu, "synology"],
  [/^qts\b|^qnap\b/iu, "qnap"],
  [/^truenas\b/iu, "truenas"],
  [/^boot2docker\b/iu, "boot2docker"],
  [/^windows\b|^microsoft windows\b/iu, "windows"],
]

function distributionName(prettyName: string | undefined): string | null {
  const name = prettyName?.trim()
  if (!name) return null
  return distributions.find(([pattern]) => pattern.test(name))?.[1] ?? "other"
}

// A VERSION_ID such as 24.04, 12, or 3.20.3; anything else is left out.
function versionId(value: string | undefined): string | null {
  const id = value?.trim() ?? ""
  return /^\d{1,4}(\.\d{1,4}){0,2}$/u.test(id) ? id : null
}

// OpenTelemetry's host.arch values. Without Docker's, the Relay's own.
function hostArch(architecture: string | undefined): string {
  switch (architecture?.trim() || arch()) {
    case "x86_64":
    case "amd64":
    case "x64":
      return "amd64"
    case "aarch64":
    case "arm64":
      return "arm64"
    case "armv6l":
    case "armv7l":
    case "arm":
      return "arm32"
    case "ppc64le":
    case "ppc64":
      return "ppc64"
    case "s390x":
      return "s390x"
    case "i386":
    case "i686":
    case "x86":
    case "ia32":
      return "x86"
    default:
      return "other"
  }
}

function securityOptions(info: DockerInfo): ReadonlySet<string> {
  return new Set(
    (info.SecurityOptions ?? []).map(
      (option) => option.split(",")[0]?.replace(/^name=/u, "") ?? ""
    )
  )
}

// Powers of two, each from its count up to the next.
function cpuBucket(count: number | undefined): string {
  if (!count || count < 1) return "unknown"
  if (count >= 64) return "64+"
  const low = 2 ** Math.floor(Math.log2(count))
  return low === 1 ? "1" : `${low}-${low * 2 - 1}`
}

// GiB, rounded first, as a machine sold with 8 GiB reports a little less.
function memoryBucket(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return "unknown"
  const gib = Math.round(bytes / 1024 ** 3)
  if (gib < 2) return "<2"
  if (gib >= 64) return "64+"
  const low = 2 ** Math.floor(Math.log2(gib))
  return `${low}-${low * 2}`
}

function hostFilesMounted(directory: string): Effect.Effect<boolean> {
  return Effect.tryPromise(async () =>
    (await stat(directory)).isDirectory()
  ).pipe(Effect.orElseSucceed(() => false))
}

function sameAttributes(
  left: Metric.Metric.AttributeSet,
  right: Metric.Metric.AttributeSet
): boolean {
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => left[key] === right[key])
  )
}
