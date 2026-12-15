# Troubleshooting

Check the target, current state and most recent operation before retrying.

## Missing instance

Run `kiln whoami`, `kiln list` and `kiln relays list`. Verify the profile, full ID, kind and permissions. A hidden resource can look absent.

## Relay offline

Check the node can reach `KILN_URL`. For a direct route, verify DNS, TLS and the proxy destination. A redirect to a login page interrupts pairing. For Cloudflare 525 or 526, inspect the origin handshake and certificate. Generate a new command for an expired join.

## Disk size after expansion

The **Node** card shows the filesystem that holds the Relay’s instance data. After you enlarge a partition, the filesystem may still have its old size. On Linux, Kiln checks direct ext and XFS partitions about once a minute and flags large differences. Normal filesystem overhead can leave a small gap.

With **Host terminal** permission and host access enabled, choose **Expand filesystem** on the Node card. Kiln checks for a single writable ext4 or XFS mount and the required tool on the node. Review the device, mount point and sizes, verify your backup, then confirm **Expand filesystem**. Kiln grows the mounted filesystem to fill the existing partition and verifies the new size. It leaves the partition table alone. You can’t undo this in Kiln.

If the request times out, the node may still be expanding the filesystem. Wait for it to finish and check the size before retrying.

If the action is unavailable or a check fails, inspect the disk. On the node, run `lsblk -o NAME,SIZE,FSTYPE,FSSIZE,MOUNTPOINTS` and `df -hT`. Match the Relay’s data location to its mount. Check for quotas or an intentional size limit before making changes.

If the partition has grown and you want to use all of it, verify your backup first. For a mounted ext4 filesystem, run `sudo resize2fs /dev/PARTITION` with the verified partition device. For XFS, run `sudo xfs_growfs /MOUNTPOINT` with the verified mount point. If the partition itself is still small or you use layered storage, follow your provider’s instructions for that layout.

Run `df -hT` again to confirm the new size. The card updates automatically.

## Live tools disconnected

Check the Relay address and TLS from your browser. Console and usage can fall back to Hearth if a direct connection fails. With the Hearth proxy, file transfers also go through Hearth. Check permissions separately if access is denied.

## App unavailable

Check the commit, build and runtime logs. Confirm the service listens on `0.0.0.0` at the route's container port. Verify DNS and TLS separately. An old revision can still answer.

## Transfer failed

Test a directory listing. For game SFTP, check the advertised host, port and NAT from the client. Stop on a host-key mismatch and verify identity. App and volume downloads go through Hearth.

## CLI exit codes

| Code | Next check |
| --- | --- |
| 1 | Read the refusal and check current state. |
| 2 | Check arguments with `--help`. |
| 3 | Verify the profile and sign-in origin. |
| 4 | Check permissions, link scope and confirmations. |
| 5 | Check network, proxy and Relay connectivity. |
| 6 or 130 | Inspect remote work after a timeout or interruption. |

When requesting help, include the version, error code, request ID and redacted message. Omit tokens, private URLs and credentials.
