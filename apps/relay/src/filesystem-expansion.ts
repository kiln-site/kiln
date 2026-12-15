import { statfs } from "node:fs/promises"

import {
  filesystemExpansionSchema,
  filesystemExpansionTokenSchema,
} from "@workspace/contracts"

import { HostAccessDisabledError, type HostShell } from "./host-shell.js"
import { expansionTarget, readPartition } from "./node-storage.js"

// The only caller input that reaches the script is a validated hexadecimal
// digest. The kernel supplies the device numbers. Resolve them again in the
// host mount namespace and reject ambiguous, layered or read-only mounts.
async function checkMount(
  root: string,
  shell: HostShell,
  token: string | null
) {
  if (!shell.enabled) throw new HostAccessDisabledError()
  const { id, bytes, totalBytes, filesystem } = await expansionTarget(root)
  const script = `set -efu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
refuse() { echo "refused $1"; exit 0; }
id=${id}
sys=/sys/dev/block/$id
[ -f "$sys/partition" ] && [ -d "$sys/../device" ] || refuse "A direct disk partition is required."
command -v mountpoint >/dev/null || refuse "Install mountpoint on the node to verify this filesystem."
device=$(readlink -f "/dev/block/$id") || refuse "Could not resolve the partition."
[ -b "$device" ] && [ "$(mountpoint -x "$device")" = "$id" ] || refuse "The partition changed."
[ "$(blockdev --getsize64 "$device")" = "${bytes}" ] || refuse "Could not verify the partition size."
set -- $(findmnt -rn -S "$id" -o ID,FSTYPE,FSROOT,TARGET,VFS-OPTIONS)
[ "$#" = 5 ] && [ "$3" = / ] || refuse "A single mount of the entire filesystem is required."
[ "$2" = "${filesystem}" ] || refuse "Kiln can only expand ext4 and XFS filesystems."
mount=$4
case "$mount" in *[!a-zA-Z0-9_./-]*) refuse "This mount path requires manual expansion." ;; esac
case ",$5," in *,rw,*) ;; *) refuse "The filesystem is read-only." ;; esac
[ "$(mountpoint -d "$mount")" = "$id" ] || refuse "The mount changed."
mountId=$1
set -- $(stat -fLc '%b %S' "$mount")
[ "$#" = 2 ] && [ "$(($1 * $2))" = "${totalBytes}" ] || refuse "The filesystem size changed or a quota is active."
tool=${filesystem === "ext4" ? "resize2fs" : "xfs_growfs"}
command -v "$tool" >/dev/null || refuse "Install $tool on the node to expand this filesystem."
identity=$(printf '%s\\n' "$id" "$device" "$mountId" "$mount" "$tool" ${bytes} ${totalBytes} | sha256sum)
digest=\${identity%% *}
${
  token === null
    ? 'printf "%s %s %s\\n" "$digest" "$device" "$mount"'
    : `[ "$digest" = "${token}" ] || refuse "The disk changed. Close this dialog and check again."
${filesystem === "ext4" ? 'resize2fs "$device"' : 'xfs_growfs -d "$mount"'} >/dev/null
echo expanded`
}`
  const output = (
    await shell.runScript(script, token ? 240_000 : 15_000)
  ).trim()
  if (output.startsWith("refused ")) throw new Error(output.slice(8))
  return { output, id, partitionBytes: bytes, totalBytes, filesystem }
}

export async function inspectFilesystem(root: string, shell: HostShell) {
  const { output, ...target } = await checkMount(root, shell, null)
  const [token, device, mountPoint] = output.split(" ")
  return filesystemExpansionSchema.parse({
    ...target,
    token,
    device,
    mountPoint,
  })
}

export async function expandFilesystem(
  root: string,
  shell: HostShell,
  token: unknown
) {
  const { output, totalBytes, id, partitionBytes } = await checkMount(
    root,
    shell,
    filesystemExpansionTokenSchema.parse(token)
  )
  const after = await statfs(root)
  const size = after.blocks * after.bsize
  const partition = await readPartition(root)
  if (
    output !== "expanded" ||
    partition?.id !== id ||
    partition.bytes !== partitionBytes ||
    !Number.isSafeInteger(size) ||
    size <= totalBytes ||
    size > partitionBytes
  ) {
    throw new Error(
      "Could not verify a larger filesystem. Check the node before trying again."
    )
  }
  return size
}
