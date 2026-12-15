# Terminal sessions

Open a shell in a running service or on its host.

## Pick the target

| Task | Open |
| --- | --- |
| Inspect a Compose container | App → Terminal → service |
| Check a world directory | Game server → Terminal |
| Send a game command | Game server → [Console](/console) |
| Inspect a database container | Database → Terminal |
| Run SQL | Database → [Viewer](/queries) |
| Inspect the host | Relay → Terminal |
| Check a Tailscale gateway | Tunnel → Terminal → gateway |
| Inspect a Kiln service as a platform admin | Kiln → Terminal → container |

## Check a mount

Choose the App's `web` service. In a Linux container with a shell, check the working directory, current user and mounted path.

```sh
pwd
id
ls -ld /data
```

Compare the owner and permissions with the user running the service. If the path is missing, check the [mount](/volumes) and selected service.

## Reconnect

An interrupted connection can leave the shell running. Reopen the same target and check the prompt before repeating a command. **Restart session** ends the shell and its running command across open tabs.
