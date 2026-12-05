import {
  appMountFileName,
  type AppMount,
  type RelayAppContainer,
  type RelayVolume,
} from "@workspace/contracts"

import {
  mountAwaitsDeploy,
  mountedSource,
  mountsLeftBehind,
  type WantedMount,
} from "@/lib/app-mount-drift"
import type { ComposeMount } from "@/lib/compose-mounts"

// What an App mounts, and so keeps across deploys: the mounts its settings
// name, then what its Compose file mounts itself, each with what it is,
// whether Kiln keeps and backs up what's written there, and whether a
// deploy has yet to apply it. Its page shows this, and the CLI answers
// with it.

export type StorageContainer = Pick<
  RelayAppContainer,
  "createdAt" | "labels" | "mounts" | "name" | "service"
>

export type StorageVolume = Pick<
  RelayVolume,
  "dockerName" | "id" | "name" | "sizeBytes"
>

/** What a mount mounts. */
export type AppStorageSource =
  // A named volume: a Kiln volume, by its ID and name, or one a Compose
  // file names that Kiln doesn't manage. A Compose file's own name for it
  // is its mount's source. `missing` when its settings name a Kiln volume
  // the Relay no longer has.
  | {
      readonly type: "volume"
      readonly dockerName: string | null
      readonly missing: boolean
      readonly name: string | null
      readonly sizeBytes: number | null
      readonly volumeId: string | null
    }
  // A volume Docker makes anew on every deploy.
  | { readonly type: "anonymous" }
  // A path on the node.
  | { readonly type: "host"; readonly path: string }
  // A path a Compose file names beside itself, under the App's folder.
  | { readonly type: "app-folder"; readonly path: string }
  // A file its settings keep.
  | { readonly type: "file" }
  // A config or secret a Compose file mounts.
  | { readonly type: "compose-file"; readonly name: string }

/**
 * Why what's written there may be lost or isn't backed up; null while Kiln
 * keeps and backs it up.
 */
export type AppStorageKept =
  // Docker makes a new, empty volume there on every deploy.
  | "anonymous"
  // A path in a repository's checkout, which each deployment replaces.
  | "checkout"
  // A path beside a Compose file written in Hearth, kept on the node.
  | "beside"
  // A path on the node.
  | "node"
  // A volume a Compose file names or configures itself.
  | "unmanaged"
  // A writable file written again from its settings on each deploy.
  | "writableFile"

export interface AppStorageMount {
  /** Stable across reads: its settings' mount ID, or its Compose key. */
  readonly id: string
  readonly origin:
    | { readonly kind: "config"; readonly mount: AppMount }
    | { readonly kind: "compose"; readonly mount: ComposeMount }
  readonly service: string | null
  readonly target: string
  readonly readOnly: boolean
  readonly source: AppStorageSource
  readonly kept: AppStorageKept | null
  /** The Kiln file that set it, by its path, which holds it as it is. */
  readonly held: string | null
  /** What a container shows once it is deployed. */
  readonly wanted: WantedMount
  /** Whether a container that should mount it doesn't, as it's set, yet. */
  readonly awaitsDeploy: boolean
}

export interface AppStorage {
  readonly mounts: ReadonlyArray<AppStorageMount>
  /**
   * Where its image keeps data that nothing is mounted at: Docker makes a
   * new, empty volume there on every deploy.
   */
  readonly unkept: ReadonlyArray<{ path: string; service: string }>
  /** Whether a deploy has changes to what it mounts to apply. */
  readonly pending: boolean
}

/**
 * Each service's containers newest first, as what a service mounts now is
 * read from its newest: a deployment replacing one briefly runs two.
 */
export function newestContainersFirst<Container extends StorageContainer>(
  containers: ReadonlyArray<Container>
): Array<Container> {
  return [...containers].sort(
    (left, right) =>
      left.service.localeCompare(right.service) ||
      (right.createdAt ?? "").localeCompare(left.createdAt ?? "") ||
      left.name.localeCompare(right.name)
  )
}

/**
 * The project its Relay runs its Compose file as, which names its volumes.
 * A project rolled over beside the last carries its deployment's ID, but
 * one with volumes is never rolled.
 */
export function composeProjectOf(
  appId: string,
  containers: ReadonlyArray<StorageContainer>
): string {
  const label = containers.find(
    (container) => container.labels["com.docker.compose.project"]
  )?.labels["com.docker.compose.project"]
  return label?.replace(/-\d{14}$/u, "") ?? `kiln-app-${appId}`
}

/**
 * What a variable in the Compose file made a mount, as the service's
 * running container has it: whether it's a volume, and the volume's name.
 * A mount the file names itself is as the file says, which may be ahead of
 * what's deployed: a volume renamed there is a new one, though the
 * container still has the old.
 */
export function runningComposeMount(
  containers: ReadonlyArray<StorageContainer>,
  mount: ComposeMount
): ComposeMount {
  if (mount.kind !== "bind" && mount.kind !== "volume") return mount
  // A variable in its source, or in the name it's declared with.
  if (!mount.source.includes("$") && !mount.dockerName?.includes("$")) {
    return mount
  }
  const running = containers
    .find((container) => container.service === mount.service)
    ?.mounts.find((candidate) => candidate.destination === mount.target)
  if (running?.type === "volume") {
    return { ...mount, dockerName: running.source, kind: "volume" }
  }
  if (running?.type === "bind") {
    return { ...mount, dockerName: null, kind: "bind" }
  }
  return mount
}

export interface AppStorageInput {
  /** What its settings mount. */
  readonly mounts: ReadonlyArray<AppMount>
  /**
   * Its Compose file's mounts, as `runningComposeMount` resolves them, null
   * until the file is read or for one that doesn't read as Compose; and
   * whether the file is written in Hearth rather than a repository. Null
   * for an App that runs no Compose file.
   */
  readonly compose: {
    readonly editable: boolean
    readonly mounts: ReadonlyArray<ComposeMount> | null
  } | null
  /** Its containers, newest first in each service (`newestContainersFirst`). */
  readonly containers: ReadonlyArray<StorageContainer>
  /** Its Relay's volumes it uses; undefined until they're read. */
  readonly volumes: ReadonlyArray<StorageVolume> | undefined
  /** Whether its Relay knows which volumes settings name, so one is missing. */
  readonly referencesKnown: boolean
  /** Where its image keeps data, as its Relay reports. */
  readonly unkept: ReadonlyArray<{ path: string; service: string }>
  /** The Kiln file it follows: its path, and the mounts it set. */
  readonly held: {
    readonly by: string
    readonly mounts: ReadonlyArray<string>
  } | null
  /**
   * Whether the files it mounts are read with their contents, which only
   * those who manage it are given.
   */
  readonly withFileContents: boolean
  readonly runsCompose: boolean
  /** A deployment under way is what would apply changes. */
  readonly deploying: boolean
}

export function describeAppStorage(input: AppStorageInput): AppStorage {
  const unchecked = [
    ...input.mounts.map((mount) => configMount(input, mount)),
    ...(input.compose?.mounts ?? []).map((mount) => composeMount(input, mount)),
  ]
  const mounts = unchecked.map((mount) => ({
    ...mount,
    // What Compose copies in no container shows as a mount.
    awaitsDeploy:
      !input.deploying &&
      !(mount.origin.kind === "compose" && mount.origin.mount.copied) &&
      mountAwaitsDeploy(input.containers, mount.wanted),
  }))
  // A Compose file's own anonymous volumes are mounts already.
  const unkept = input.unkept.filter(
    (place) =>
      !mounts.some(
        (mount) =>
          mount.target === place.path &&
          (mount.service === null || mount.service === place.service)
      )
  )
  // A Compose file not read yet can't say what's no longer wanted.
  const composeKnown = input.compose === null || input.compose.mounts !== null
  const pending =
    mounts.some((mount) => mount.awaitsDeploy) ||
    (!input.deploying &&
      composeKnown &&
      mountsLeftBehind(
        input.containers,
        mounts.map((mount) => mount.wanted),
        { compose: input.runsCompose }
      ))
  return { mounts, pending, unkept }
}

type Described = Omit<AppStorageMount, "awaitsDeploy">

function configMount(input: AppStorageInput, mount: AppMount): Described {
  const base = {
    held: input.held?.mounts.includes(`${mount.service ?? ""}:${mount.target}`)
      ? input.held.by
      : null,
    id: `config:${mount.id}`,
    origin: { kind: "config", mount } as const,
    readOnly: mount.readOnly,
    service: mount.service,
    target: mount.target,
  }
  const wanted = (shown: Pick<WantedMount, "readOnly" | "source">) => ({
    ...shown,
    service: mount.service,
    target: mount.target,
  })
  const { source } = mount
  switch (source.type) {
    case "volume": {
      const volume = input.volumes?.find(
        (candidate) => candidate.id === source.volumeId
      )
      return {
        ...base,
        kept: null,
        source: {
          dockerName: volume?.dockerName ?? null,
          missing:
            input.volumes !== undefined && input.referencesKnown && !volume,
          name: volume?.name ?? null,
          sizeBytes: volume?.sizeBytes ?? null,
          type: "volume",
          volumeId: source.volumeId,
        },
        wanted: wanted({
          readOnly: mount.readOnly,
          source: volume?.dockerName ?? null,
        }),
      }
    }
    case "host":
      return {
        ...base,
        kept: "node",
        source: { path: source.path, type: "host" },
        wanted: wanted({ readOnly: mount.readOnly, source: source.path }),
      }
    case "file":
      return {
        ...base,
        kept: mount.readOnly ? null : "writableFile",
        source: { type: "file" },
        // Kept on the node under its deployment, so its name is what shows.
        wanted: {
          ...wanted({ readOnly: mount.readOnly, source: null }),
          // Those who can't manage the App get its files without their
          // contents, so there's nothing of theirs to compare.
          ...(input.withFileContents && {
            sourceFile: appMountFileName(mount.id, source.content),
          }),
        },
      }
  }
}

function composeMount(input: AppStorageInput, mount: ComposeMount): Described {
  const relative = mount.kind === "bind" && mount.source.startsWith(".")
  // A named volume is a Kiln volume when Kiln keeps it for the file, found
  // by what the service's container mounts there, or when the file names
  // one itself.
  const dockerName =
    mount.kind === "volume" && mount.source
      ? (mount.dockerName ?? mountedSource(input.containers, mount))
      : null
  const volume =
    dockerName === null
      ? undefined
      : input.volumes?.find((candidate) => candidate.dockerName === dockerName)
  const source = ((): AppStorageSource => {
    switch (mount.kind) {
      case "volume":
        return mount.source
          ? {
              dockerName,
              missing: false,
              name: volume?.name ?? null,
              sizeBytes: volume?.sizeBytes ?? null,
              type: "volume",
              volumeId: volume?.id ?? null,
            }
          : { type: "anonymous" }
      case "bind":
        return relative
          ? { path: mount.source, type: "app-folder" }
          : { path: mount.source, type: "host" }
      default:
        return { name: mount.source, type: "compose-file" }
    }
  })()
  const editable = input.compose?.editable ?? false
  return {
    held: null,
    id: `compose:${mount.key}`,
    kept:
      mount.kind === "volume"
        ? !mount.source
          ? "anonymous"
          : // Kiln keeps it for the file, or the file names a Kiln volume.
            mount.dockerName === null || volume
            ? null
            : "unmanaged"
        : mount.kind === "bind"
          ? !relative
            ? "node"
            : // A file written in Hearth keeps its paths beside it on the
              // node; a repository's are in its checkout.
              editable
              ? "beside"
              : "checkout"
          : null,
    origin: { kind: "compose", mount },
    readOnly: mount.readOnly,
    service: mount.service,
    source,
    target: mount.target,
    wanted: {
      // A config's or secret's access is its own, and a relative path is
      // the node's by then.
      readOnly:
        mount.kind === "volume" || mount.kind === "bind"
          ? mount.readOnly
          : null,
      service: mount.service,
      source:
        mount.kind === "volume"
          ? (mount.dockerName ?? volume?.dockerName ?? null)
          : mount.kind === "bind" && mount.source.startsWith("/")
            ? mount.source
            : null,
      target: mount.target,
    },
  }
}
